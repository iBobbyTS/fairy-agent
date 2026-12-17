import io
import json
import os
import tempfile
import unittest
from contextlib import closing, redirect_stderr
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread
from unittest.mock import Mock, patch

from dream_api import DreamAPI, DreamModel, ModelUnavailable, configured_api
from dreams import DAY
from memory import MemoryServer, MemoryStore, DEFAULT_ADMIN_ORIGIN


class DreamBoundaryTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.tokens = {role: role * 8 for role in ("code", "chat", "ambient")}
        self.engine = Mock()
        self.engine.request.return_value = {"ok": True}
        legacy = "legacy" * 5
        api = DreamAPI(self.engine, self.tokens, legacy)
        server = MemoryServer(("127.0.0.1", 0), MemoryStore(Path(folder.name) / "memory"),
                              legacy, DEFAULT_ADMIN_ORIGIN, api)
        self.port = server.server_port
        reader = Thread(target=server.serve_forever, args=(0.01,))
        reader.start()
        self.addCleanup(server.server_close)
        self.addCleanup(reader.join)
        self.addCleanup(server.shutdown)

    def send(self, op, role, body):
        with closing(HTTPConnection("127.0.0.1", self.port, timeout=3)) as http:
            http.request("POST", "/v1/dream/" + op, json.dumps(body), {
                "Content-Type": "application/json",
                "Authorization": "Bearer " + self.tokens.get(role, role),
            })
            result = http.getresponse()
            return result.status, json.load(result)

    def test_no_role_elevation(self):
        for invalid in ("legacy" * 5, "unknown"):
            self.assertEqual(self.send("spaces", invalid, {})[0], 401)
        for role in ("ambient", "code"):
            for op in ("list", "spaces", "move", "update", "detach"):
                self.assertEqual(self.send(op, role, {})[0], 403)
            self.assertEqual(self.send("context", role, {"role": "chat", "scope": "x"})[0], 400)
        self.engine.request.assert_not_called()
        self.assertEqual(self.send("context", "code", {"scope": "p"})[0], 200)
        self.engine.request.assert_called_once_with("code", "context", {"scope": "p"})

    def test_evidence_and_mutations(self):
        evidence = dict(scope="abc", user="hello", assistant="", threadId="thread", eventId="one", at=1)
        for change in ({"user": ""}, {"scope": "a\nb"}, {"at": True}, {"user": "a" * 12001},
                       {"user": "\ud800"}, {"tool": "test"}):
            self.assertEqual(self.send("ingest", "chat", evidence | change)[0], 400)
        self.assertEqual(self.send("update", "chat", {"space": "s", "action": "forget"})[0], 400)
        self.assertEqual(self.send("update", "chat", {"space": "s", "id": "x", "action": []})[0], 400)
        self.engine.request.assert_not_called()
        self.assertEqual(self.send("ingest", "ambient", evidence | {"user": "api_key=test_secret"}), (200, {"ok": True}))
        self.assertEqual(self.engine.request.call_args.args[-1]["user"], "[redacted]")
        self.engine.request.side_effect = RuntimeError("secret data")
        status, error = self.send("context", "ambient", {"scope": "a"})
        self.assertEqual(status, 503)
        self.assertNotIn("secret", str(error))

    def test_config_rejects_credential_reuse_and_plaintext(self):
        with self.assertRaises(ValueError):
            DreamAPI(self.engine, self.tokens, self.tokens["chat"])
        with self.assertRaises(ValueError):
            DreamAPI(self.engine, self.tokens | {"code": self.tokens["ambient"]}, "other")
        with self.assertRaises(ValueError):
            DreamModel("http://example.com/api", "model", "key")


class DreamResponse:
    def __init__(self, answer):
        self.body = json.dumps({"choices": [{
            "finish_reason": "stop", "message": {"content": json.dumps(answer)},
        }]}).encode()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self, limit=-1):
        return self.body


class DreamProjectionTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.projection = self.root / "models.json"
        tokens = {role: role * 8 for role in ("code", "chat", "ambient")}
        self.env = {
            "DREAM_CHAT_TOKEN": tokens["chat"],
            "DREAM_AMBIENT_TOKEN": tokens["ambient"],
            "DREAM_CODE_TOKEN": tokens["code"],
            "DREAM_API_URL": "http://127.0.0.1:9100/env/chat/completions",
            "DREAM_MODEL": "environment-model",
            "DREAM_API_KEY": "environment-secret-key",
        }

    def configured(self, name="memory", **overrides):
        memory = self.root / (name + ".sqlite3")
        with patch.dict(os.environ, self.env | overrides, clear=True):
            return configured_api(memory, "legacy" * 5)

    def request(self, api):
        opener = Mock()
        opener.open.return_value = DreamResponse({"items": []})
        with patch("dream_api.build_opener", return_value=opener), redirect_stderr(io.StringIO()):
            result = api.store.generate("system", {"space": "chat:unit:a"})
        self.assertEqual(result, {"items": []})
        return opener.open.call_args.args[0]

    def assert_projected(self, request, url, model, key):
        self.assertEqual(request.full_url, url)
        self.assertEqual(json.loads(request.data)["model"], model)
        self.assertEqual(request.get_header("Authorization"), "Bearer " + key)

    def assert_unavailable(self, path, key, name):
        api = self.configured(name, MEMORY_MODEL_PROJECTION=str(path))
        evidence = {"scope": "a", "eventId": "one", "threadId": "t", "at": 1,
                    "user": "brand=blue", "assistant": ""}
        self.assertEqual(api.store.request("chat", "ingest", evidence), {"ok": True})
        opener = Mock()
        log = io.StringIO()
        with patch("dream_api.build_opener", return_value=opener), redirect_stderr(log):
            failures = api.store.run_due(DAY, force=True)
        self.assertEqual(failures, 1)
        opener.open.assert_not_called()
        self.assertIn("Dream model unavailable", log.getvalue())
        self.assertNotIn(key, log.getvalue())
        return api

    def test_projection_supplies_url_model_and_key_and_is_reread(self):
        first = {"revision": "1", "url": "http://127.0.0.1:9101/chat/completions",
                 "model": "project-model-one", "apiKey": "project-secret-one"}
        self.projection.write_text(json.dumps(first), encoding="utf-8")
        api = self.configured(MEMORY_MODEL_PROJECTION=str(self.projection))
        request = self.request(api)
        self.assert_projected(request, first["url"], first["model"], first["apiKey"])
        second = {"revision": "2", "url": "http://localhost:9102/chat/completions",
                  "model": "project-model-two", "apiKey": "project-secret-two"}
        self.projection.write_text(json.dumps(second), encoding="utf-8")
        request = self.request(api)
        self.assert_projected(request, second["url"], second["model"], second["apiKey"])

    def test_unset_projection_uses_environment(self):
        api = self.configured()
        request = self.request(api)
        self.assert_projected(request, self.env["DREAM_API_URL"], self.env["DREAM_MODEL"],
                              self.env["DREAM_API_KEY"])

    def test_invalid_projection_json_is_unavailable_without_leaking_key(self):
        key = "projection-json-secret-key"
        self.projection.write_text(
            '{"revision": "1", "url": "http://127.0.0.1:9101/chat/completions", '
            '"model": "project-model", "apiKey": "' + key, encoding="utf-8")
        api = self.assert_unavailable(self.projection, key, "invalid-json")
        log = io.StringIO()
        with redirect_stderr(log), self.assertRaises(ModelUnavailable) as raised:
            api.store.generate("system", {"space": "chat:unit:a"})
        self.assertIn("Dream model unavailable", log.getvalue())
        self.assertNotIn(key, log.getvalue())
        self.assertNotIn(key, str(raised.exception))

    def test_missing_empty_or_invalid_fields_are_unavailable(self):
        key = "projection-field-secret-key"
        complete = {"revision": "1", "url": "http://127.0.0.1:9101/chat/completions",
                    "model": "project-model", "apiKey": key}
        cases = []
        for field in complete:
            missing = complete.copy()
            del missing[field]
            cases.append(("missing-" + field, missing))
            cases.append(("empty-" + field, complete | {field: ""}))
        cases.append(("invalid-url", complete | {"url": "http://example.com/api"}))
        for name, projection in cases:
            with self.subTest(case=name):
                path = self.root / (name + ".json")
                path.write_text(json.dumps(projection), encoding="utf-8")
                self.assert_unavailable(path, key, "fields-" + name)

    def test_missing_projection_file_is_unavailable(self):
        self.assert_unavailable(self.root / "absent.json", "missing-file-secret-key", "missing-file")
