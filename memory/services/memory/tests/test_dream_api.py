import io
import json
import os
import tempfile
import time
import unittest
from contextlib import closing, redirect_stderr
from http.client import HTTPConnection
from pathlib import Path
from queue import Queue
from threading import Event, Thread, current_thread
from unittest.mock import Mock, patch

from dream_api import DreamAPI, DreamModel, ModelUnavailable, configured_api
from dreams import DAY, DreamStore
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

    def test_summary_is_chat_only_and_never_accepts_a_route_or_arbitrary_prompt(self):
        data = {"assistant": "A. B."}
        for role in ("ambient", "code"):
            self.assertEqual(self.send("summary", role, data)[0], 403)
        self.assertEqual(self.send("summary", "chat", data | {"model": "other"})[0], 400)
        self.engine.generate.assert_not_called()
        self.engine.generate.return_value = {"sentences": ["A."]}
        self.assertEqual(self.send("summary", "chat", data), (200, {"sentences": ["A."]}))
        self.assertEqual(self.engine.generate.call_args.args[1], {"space": "chat:summary", "answer": "A. B."})
        self.engine.generate.return_value = {"sentences": ["Made up."]}
        self.assertEqual(self.send("summary", "chat", data)[0], 503)
        self.engine.request.assert_not_called()

    def test_extractive_summary_can_exceed_target_but_not_hard_limit(self):
        for size, expected in ((320, 200), (321, 503)):
            text = "甲" * (size - 1) + "。"
            self.engine.generate.return_value = {"sentences": [text]}
            self.assertEqual(self.send("summary", "chat", {"assistant": text})[0], expected)
            self.assertIn("220", self.engine.generate.call_args.args[0])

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


class DreamScheduleTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(time.tzset)
        self.enterContext(patch.dict(os.environ, TZ="UTC0"))
        time.tzset()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        def ignore_changes(system, payload):
            if ":unit:" not in payload["space"]:
                return {"select": []}
            return {"items": [], "ignored": [row["ref"] for row in payload["changes"]]}

        self.model = Mock(side_effect=ignore_changes)
        self.store = DreamStore(Path(folder.name) / "dreams", self.model)
        self.clock = self.enterContext(patch("dream_api.time"))
        self.clock.time.return_value = DAY / 1000
        self.waits = Queue()

    def ingest(self, event, at, scope="a"):
        self.store.request("chat", "ingest", dict(scope=scope, user="sample", assistant="",
                                                  threadId="t", eventId=event, at=at))

    def start(self, *, tick=None):
        # Observe actual worker waits without sleeping for a day or polling for results.
        wait = self.store.schedule_changed.wait

        def observe(timeout):
            self.worker = current_thread()
            self.waits.put(timeout)
            if tick and timeout:
                tick(timeout)
                return False
            return wait(timeout)

        self.store.schedule_changed.wait = observe
        stop = DreamAPI(self.store, {}, "legacy").start()

        def shutdown():
            stop.set()
            if hasattr(self, "worker"):
                self.worker.join(5)
                self.assertFalse(self.worker.is_alive())

        self.addCleanup(shutdown)

    def test_idle_until_commit_and_force_cancels_future_deadline(self):
        self.store.run_due = Mock(wraps=self.store.run_due)
        self.start()
        self.assertIsNone(self.waits.get(timeout=5))
        self.ingest("today", DAY)
        self.assertEqual(self.waits.get(timeout=5), 1)
        self.store.run_due.assert_not_called()
        self.assertEqual(self.store.run_due(DAY, force=True), 0)
        self.assertIsNone(self.waits.get(timeout=5))
        self.model.assert_called_once()
        self.ingest("late", 1)
        self.assertEqual(self.waits.get(timeout=5), 1)
        self.store.request("chat", "move", dict(threadId="t", scope="b"))
        self.assertIsNone(self.waits.get(timeout=5))
        self.assertEqual(self.model.call_args.args[1]["space"], "chat:unit:b")

    def test_restart_runs_overdue_then_wakes_exactly_at_local_midnight(self):
        os.environ["TZ"] = "CST-8"
        midnight = DAY - 8 * 3_600_000
        self.ingest("yesterday", midnight - 1)
        self.ingest("today", midnight)
        self.store = DreamStore(self.store.path, self.model)
        self.clock.time.return_value = (midnight + DAY - 250) / 1000

        def advance(seconds):
            self.clock.time.return_value += seconds

        self.start(tick=advance)
        self.assertEqual(self.waits.get(timeout=5), 0.25)
        self.assertIsNone(self.waits.get(timeout=5))
        self.assertEqual([[r["at"] for r in c.args[1]["changes"]]
                          for c in self.model.call_args_list], [[midnight - 1], [midnight]])

    def test_clock_jumps_past_midnight_without_writes_or_polling_sqlite(self):
        self.ingest("today", DAY)
        self.store.next_due_ms = Mock(wraps=self.store.next_due_ms)
        times = iter([DAY / 1000 + 1, DAY / 1000 + 0.5, 3 * DAY / 1000])

        def jump(seconds):
            self.clock.time.return_value = next(times)

        self.start(tick=jump)
        self.assertEqual([self.waits.get(timeout=5) for _ in range(4)], [1, 1, 1, None])
        self.model.assert_called_once()
        self.assertEqual(self.store.next_due_ms.call_count, 2)  # First read and post-pass.

    def test_zone_change_while_waiting_rechecks_closed_inputs(self):
        self.ingest("closed in new zone", DAY)
        self.clock.time.return_value = DAY / 1000 + 17 * 3600

        def change_zone(seconds):
            os.environ["TZ"] = "CST-8"

        self.start(tick=change_zone)
        self.assertEqual(self.waits.get(timeout=5), 1)
        self.assertIsNone(self.waits.get(timeout=5))
        self.model.assert_called_once()

    def test_commit_between_read_and_wait_is_not_lost(self):
        original = self.store.next_due_ms

        def snapshot():
            due = original()
            self.store.next_due_ms = original
            self.store.request("chat", "update", dict(space="chat:unit:a", action="save",
                                                      key="brand", text="blue"))
            return due

        self.store.next_due_ms = snapshot
        self.start()
        self.assertIsNone(self.waits.get(timeout=5))
        self.assertIsNone(self.waits.get(timeout=5))
        self.model.assert_called_once()
        self.assertEqual(self.model.call_args.args[1]["space"], "chat:global")
        self.store.request("chat", "update", dict(space="chat:unit:a", action="save",
                                                  key="brand", text="green"))
        self.assertEqual(self.waits.get(timeout=5), 1)

    def test_incomplete_pass_backs_off_despite_concurrent_ingest_then_retries(self):
        self.ingest("before", 1)

        accept = self.model.side_effect

        def fail_once(system, payload):
            self.model.side_effect = accept
            self.ingest("during", 2)
            raise RuntimeError("private failure")

        self.model.side_effect = fail_once
        log = self.enterContext(redirect_stderr(io.StringIO()))
        backoff = self.enterContext(patch("dream_api._RefreshStop.wait", return_value=False))
        self.start()
        self.assertIsNone(self.waits.get(timeout=5))
        backoff.assert_called_once_with(300)
        self.assertNotIn("private", log.getvalue())
        self.assertEqual(self.model.call_count, 2)
        self.assertEqual([r["at"] for r in self.model.call_args.args[1]["changes"]], [1, 2])

    def test_shutdown_interrupts_backoff_after_deadline_read_error(self):
        def backoff(stop, timeout):
            self.worker = current_thread()
            self.waits.put(timeout)
            return Event.wait(stop, timeout)

        self.store.next_due_ms = Mock(side_effect=OSError("database unavailable"))
        self.enterContext(redirect_stderr(io.StringIO()))
        self.enterContext(patch("dream_api._RefreshStop.wait", backoff))
        self.start()
        self.assertEqual(self.waits.get(timeout=5), 300)
        self.model.assert_not_called()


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

    def test_no_output_cap_or_implicit_replay(self):
        generate = DreamModel("https://api.deepseek.com/v1/chat/completions", "deepseek-flash", "test")
        cut = DreamResponse({"items": []})
        cut.body = json.dumps({"choices": [{"finish_reason": "length"}]}).encode()
        with patch("dream_api.build_opener") as factory:
            op = factory.return_value.open
            op.side_effect = [cut, TimeoutError(), DreamResponse({"items": []})]
            with self.assertRaisesRegex(RuntimeError, "Incomplete"):
                generate("system", {"space": "chat:global"})
            op.assert_called_once()
            with self.assertRaises(TimeoutError):
                generate("system", {"space": "chat:global"})
            self.assertEqual(op.call_count, 2)
            compatible = DreamModel("https://example.org/chat/completions", "deepseek-flash", "test")
            compatible("system", {"space": "chat:global"})
            sent = [json.loads(c.args[0].data) for c in op.call_args_list]
            self.assertTrue(all("max_tokens" not in body for body in sent))
            self.assertEqual(sent[0]["reasoning_effort"], "high")
            self.assertEqual(sent[0]["thinking"], {"type": "enabled"})
            self.assertEqual(sent[-1]["thinking"], {"type": "disabled"})

    def test_codex_failure_accounting_distinguishes_unconfirmed_stream_and_incomplete_usage(self):
        from dream_api import CodexDreamModel
        model = CodexDreamModel("gpt-6.3-astra", "high", dict(type="oauth", access="test", accountId="test", expires=2**48))
        event = dict(type="response.incomplete", response=dict(usage=dict(total_tokens=301),
                                                               error="private diagnostics", output=["partial"]))
        with patch("dream_api.build_opener") as factory:
            send = factory.return_value.open
            send.side_effect = [io.BytesIO(b"data: "+json.dumps(event).encode()+b"\n"),io.BytesIO(b"")]
            for status, usage in (("response.incomplete", {"total_tokens":301}), ("stream_ended", None)):
                with self.assertRaisesRegex(RuntimeError, "Incomplete Dream generation"):
                    model("input", {})
                self.assertEqual(model.receipt, dict(status=status, usage=usage))
            self.assertEqual(send.call_count, 2)

    def test_subscription_uses_only_selected_model_and_final_message(self):
        config = dict(revision="v1", provider="openai-codex", model="gpt-6.3-astra", reasoningEffort="high",
                      credential=dict(type="oauth", access="test", accountId="account", expires=2**48))
        api = self.configured(MEMORY_MODEL_PROJECTION=str(self.projection))
        def stream(status):
            reply = dict(status=status, output=[{"type": "reasoning"}, dict(type="message", role="assistant",
                         content=[dict(type="output_text", text=json.dumps({"items": []}))])])
            return io.BytesIO(b"data: " + json.dumps(dict(type="response.completed", response=reply)).encode()+b"\n")
        with patch("dream_api.build_opener") as factory:
            op = factory.return_value.open
            item = dict(type="message", role="assistant", content=[dict(type="output_text", text='{"items":[]}')])
            events = [dict(type="response.output_item.done", item=item),
                      dict(type="response.done", response=dict(status="completed", output=[]))]
            split = io.BytesIO(b"".join(b"data: " + json.dumps(e).encode() + b"\n\n" for e in events))
            op.side_effect = [stream("completed"), split, stream("incomplete"), io.BytesIO(b"data: {}\n")]
            self.projection.write_text(json.dumps(config))
            self.assertEqual(api.store.generate("system", {"space": "x"}), {"items": []})
            req = op.call_args.args[0]
            self.assertEqual(req.full_url, "https://chatgpt.com/backend-api/codex/responses")
            self.assertEqual(req.get_header("Chatgpt-account-id"), "account")
            body = json.loads(req.data)
            self.assertFalse(body["store"])
            self.assertTrue(body["stream"])
            self.assertEqual(body["reasoning"], {"effort": "high"})
            self.assertEqual(body["model"], "gpt-6.3-astra")
            self.assertNotIn("max_output_tokens", body)
            self.assertEqual(api.store.generate("system", {"space": "x"}), {"items": []})
            self.projection.write_text(json.dumps(config | dict(model="other", reasoningEffort="low")))
            for _ in range(2):
                with self.assertRaisesRegex(RuntimeError, "Incomplete"):
                    api.store.generate("system", {"space": "x"})
            self.assertEqual(json.loads(op.call_args.args[0].data)["reasoning"], {"effort": "low"})
            config["credential"]["expires"] = 1
            self.projection.write_text(json.dumps(config))
            with self.assertRaises(ModelUnavailable), redirect_stderr(io.StringIO()):
                api.store.generate("system", {"space": "x"})
            self.assertEqual(op.call_count, 4)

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
