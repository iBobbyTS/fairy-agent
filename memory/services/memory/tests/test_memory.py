import json
import tempfile
import unittest
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread

from memory import CHAT_SCOPE, DEFAULT_ADMIN_ORIGIN, PRIVATE_SCOPE, MemoryServer, MemoryStore


TOKEN = "test-chat-credential"
ADMIN_HOST = "127.0.0.1:8782"


class MemoryHTTPTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db_path = Path(temp.name) / "memory.sqlite3"

    @contextmanager
    def running_server(self):
        store = MemoryStore(self.db_path)
        with MemoryServer(("127.0.0.1", 0), store, TOKEN, DEFAULT_ADMIN_ORIGIN) as server:
            self.port = server.server_port
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
            thread.start()
            try:
                yield store
            finally:
                server.shutdown()
                thread.join()

    def request(self, method, path, data=None, *, token=None, origin=None, host=ADMIN_HOST):
        headers = {"Host": host}
        if data is not None:
            headers["Content-Type"] = "application/json"
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        if origin is not None:
            headers["Origin"] = origin
        with closing(HTTPConnection("127.0.0.1", self.port, timeout=3)) as connection:
            connection.request(method, path, None if data is None else json.dumps(data), headers)
            response = connection.getresponse()
            body = response.read()
            if response.getheader("Content-Type", "").startswith("application/json"):
                body = json.loads(body)
            return response.status, body

    def save(self, content, source_ref):
        status, item = self.request("POST", "/v1/memories", {"content": content, "sourceRef": source_ref}, token=TOKEN)
        self.assertEqual(status, 200, item)
        return item

    def retrieve(self, query):
        status, body = self.request("POST", "/v1/retrieve", {"query": query}, token=TOKEN)
        self.assertEqual(status, 200, body)
        return body["items"]

    def test_service_identity_limits_reads_and_writes_to_chat(self):
        with self.running_server() as store:
            private = store.save(PRIVATE_SCOPE, "message:42", "Fixture red notebook")
            chat = self.save("Fixture oat milk", "message:42")
            self.assertNotEqual(chat["id"], private["id"])
            self.assertEqual(self.retrieve("FIXTURE"), [chat])
            self.assertEqual(self.retrieve("red notebook"), [])

            status, listing = self.request("GET", "/admin/memories")
            self.assertEqual(status, 200)
            self.assertCountEqual(listing["items"], [
                dict(chat, scope=CHAT_SCOPE, enabled=True),
                dict(private, scope=PRIVATE_SCOPE, enabled=True),
            ])

            for path, body in (
                ("/v1/retrieve", {"query": "fixture"}),
                ("/v1/memories", {"content": "forged", "sourceRef": "message:43"}),
            ):
                with self.subTest(path=path):
                    self.assertEqual(self.request("POST", path, body)[0], 401)
                    self.assertEqual(self.request("POST", path, body, token="wrong")[0], 401)
                    self.assertEqual(self.request("POST", path, dict(body, scope=PRIVATE_SCOPE), token=TOKEN)[0], 400)
            self.assertEqual(self.request("GET", "/admin/memories")[1], listing)

    def test_disable_survives_retry_and_restart_then_delete_removes_record(self):
        with self.running_server():
            item = self.save("Favorite fixture", "message:1")
            active = self.save("Second fixture", "message:2")
            self.assertEqual(self.save("Conflicting retry", "message:1"), item)
            self.assertEqual(self.retrieve("fixture favorite"), [item, active])

            path = f"/admin/memories/{item['id']}"
            self.assertEqual(self.request("POST", path + "/disable", origin=DEFAULT_ADMIN_ORIGIN), (204, b""))
            self.assertEqual(self.save("Favorite fixture", "message:1"), item)
            self.assertEqual(self.retrieve("fixture"), [active])

        with self.running_server():
            self.assertEqual(self.retrieve("fixture"), [active])
            status, body = self.request("GET", "/admin/memories")
            self.assertEqual(status, 200)
            self.assertEqual(body["items"], [
                dict(item, scope=CHAT_SCOPE, enabled=False),
                dict(active, scope=CHAT_SCOPE, enabled=True),
            ])
            self.assertEqual(self.request("DELETE", path, origin=DEFAULT_ADMIN_ORIGIN), (204, b""))
            self.assertEqual(self.request("GET", "/admin/memories")[1]["items"], [dict(active, scope=CHAT_SCOPE, enabled=True)])

        with self.running_server() as store:
            body = {"content": "Favorite fixture", "sourceRef": "message:1"}
            self.assertEqual(self.request("POST", "/v1/memories", body, token=TOKEN)[0], 410)
            self.assertEqual(self.retrieve("favorite"), [])
            other_scope = store.save(PRIVATE_SCOPE, "message:1", "Same source label in another scope")
            self.assertIsNotNone(other_scope)
            self.assertNotEqual(self.save("Favorite fixture", "message:3")["id"], item["id"])

    def test_retrieves_chinese_fragments_and_mixed_queries(self):
        with self.running_server():
            item = self.save("我早上喝燕麦奶，喜欢无糖OatMilk。", "message:1")
            other = self.save("我还喝豆奶。", "message:2")
            self.assertEqual(self.retrieve("燕麦奶"), [item])
            self.assertEqual(self.retrieve("燕麦奶ＯａｔＭｉｌｋ"), [item])
            self.assertEqual(self.retrieve("燕麦奶 豆奶"), [item, other])
            self.assertEqual(self.retrieve("燕麦豆奶"), [])

    def test_chat_retrieval_limits_memory_to_the_branch_and_explicit_shares(self):
        one = "11111111-1111-1111-1111-111111111111"
        two = "22222222-2222-2222-2222-222222222222"
        three = "33333333-3333-3333-3333-333333333333"
        current = f"{one}/{one}"
        path = "/v1/retrieve/chat"
        body = {"query": "fixture", "branch": current, "includeShared": False}
        with self.running_server() as store:
            mine = self.save("Fixture current", f"chat:{current}/message")
            self.save("Fixture sibling", f"chat:{one}/{two}/message")
            other = self.save("Fixture other thread", f"chat:{two}/{three}/message")
            self.save("Fixture legacy unscoped", "message:1")
            shared = self.save("Fixture shared", f"chat-shared:{two}/{three}/shared")
            store.save(PRIVATE_SCOPE, f"chat-shared:{two}/{three}/private", "Fixture private")

            self.assertEqual(self.request("POST", path, body, token=TOKEN), (200, {"items": [mine]}))
            self.assertEqual(self.request("POST", path, dict(body, branch=f"{two}/{three}"), token=TOKEN),
                             (200, {"items": [other]}))
            status, result = self.request("POST", path, dict(body, includeShared=True), token=TOKEN)
            self.assertEqual(status, 200)
            self.assertCountEqual(result["items"], [mine, shared])
            self.assertEqual(self.request("POST", path, dict(body, branch="*"), token=TOKEN)[0], 400)
            self.assertEqual(self.request("POST", path, dict(body, includeShared="false"), token=TOKEN)[0], 400)
            self.assertEqual(self.request("POST", path, body)[0], 401)

    def test_management_checks_host_and_write_origin_separately_from_service_token(self):
        with self.running_server():
            item = self.save("Oat milk", "message:1")
            path = f"/admin/memories/{item['id']}"
            for method, url in (("POST", path + "/disable"), ("DELETE", path)):
                with self.subTest(method=method):
                    self.assertEqual(self.request(method, url, token=TOKEN)[0], 403)
                    self.assertEqual(self.request(method, url, origin="null")[0], 403)
                    self.assertEqual(self.request(method, url, origin="http://127.0.0.1:8000")[0], 403)
                    self.assertEqual(self.request(method, url, origin=DEFAULT_ADMIN_ORIGIN, host="rebind.test:8782")[0], 403)
            self.assertEqual(self.request("GET", "/admin/memories", host="rebind.test:8782")[0], 403)
            self.assertEqual(self.request("GET", "/admin/memories", origin="http://other.test")[0], 403)
            self.assertEqual(self.retrieve("oat"), [item])

            for asset in ("/", "/standalone.js", "/memory-ui.js", "/memory-ui.css"):
                status, body = self.request("GET", asset)
                self.assertEqual(status, 200)
                self.assertNotIn(TOKEN.encode(), body)
                self.assertNotIn(b"MEMORY_SERVICE_TOKEN", body)


if __name__ == "__main__":
    unittest.main()
