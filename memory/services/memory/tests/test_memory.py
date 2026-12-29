import json
import unittest
from contextlib import closing
from http.client import HTTPConnection
from threading import Thread
from unittest.mock import Mock

from dream_api import DreamAPI
from dreams import PreferenceConflict
from memory import MemoryServer


CHAT = "Bearer " + "chat" * 8
JSON = ("Content-Type", "application/json")
AUTH = ("Authorization", CHAT)


class MemoryHTTPTest(unittest.TestCase):
    def setUp(self):
        self.store = Mock()
        api = DreamAPI(self.store, {"chat": "chat" * 8})
        server = MemoryServer(("127.0.0.1", 0), api)
        self.port = server.server_port
        reader = Thread(target=server.serve_forever, args=(0.01,))
        reader.start()
        self.addCleanup(server.server_close)
        self.addCleanup(reader.join)
        self.addCleanup(server.shutdown)

    def request(self, method, path, *headers, body=b""):
        with closing(HTTPConnection("127.0.0.1", self.port, timeout=3)) as connection:
            connection.putrequest(method, path)
            for key, value in headers:
                connection.putheader(key, value)
            connection.endheaders(body)
            response = connection.getresponse()
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertIsNone(response.getheader("Access-Control-Allow-Origin"))
            if response.status == 401:
                self.assertEqual(response.getheader("WWW-Authenticate"), "Bearer")
            return response.status, json.load(response)

    def test_health_is_read_only_and_needs_no_credentials_or_store(self):
        self.assertEqual(self.request("GET", "/health"), (200, {"ok": True}))
        self.assertEqual(self.request("POST", "/health", AUTH)[0], 405)
        self.assertEqual(self.request("GET", "/v1/dream/spaces", AUTH)[0], 405)
        self.store.request.assert_not_called()

    def test_retired_routes_are_not_served_even_to_owner(self):
        item = "/admin/memories/" + "a" * 32
        for method, path in (
            ("GET", "/"), ("GET", "/standalone.js"), ("GET", "/memory-ui.js"), ("GET", "/memory-ui.css"),
            ("GET", "/admin/memories"), ("POST", item + "/disable"), ("DELETE", item),
            ("POST", "/v1/memories"), ("POST", "/v1/retrieve"), ("POST", "/v1/retrieve/chat"),
        ):
            with self.subTest(method=method, path=path):
                self.assertEqual(self.request(method, path, AUTH)[0], 404)
        self.store.request.assert_not_called()

    def test_only_one_valid_authorization_header_is_accepted(self):
        for credentials in ((), (("Authorization", "Basic other"),), (AUTH, AUTH),
                            (AUTH, ("Authorization", "Bearer " + "code" * 8))):
            with self.subTest(headers=len(credentials)):
                self.assertEqual(self.request("POST", "/v1/dream/spaces", *credentials)[0], 401)
        self.store.request.assert_not_called()

    def test_preferences_require_an_authenticated_post(self):
        path = "/v1/dream/preferences"
        self.assertEqual(self.request("GET", path, AUTH)[0], 405)
        self.assertEqual(self.request("POST", path)[0], 401)
        self.assertEqual(self.request("POST", path, AUTH, AUTH)[0], 401)
        self.store.request.assert_not_called()

    def test_preferences_errors_never_expose_private_details(self):
        for error, status in ((ValueError, 400), (PreferenceConflict, 409), (RuntimeError, 503)):
            with self.subTest(error=error):
                self.store.request.side_effect = error("private details")
                body = b'{"content":"","revision":0}'
                actual, response = self.request("POST", "/v1/dream/preferences", AUTH, JSON,
                                                ("Content-Length", str(len(body))), body=body)
                self.assertEqual(actual, status)
                self.assertNotIn("private", str(response))

    def test_json_boundaries_are_enforced_before_dispatch(self):
        length = ("Content-Length", "2")
        for headers, status in (
            ((), 415), ((JSON,), 400), ((JSON, length, length), 400),
            ((JSON, ("Content-Length", "-1")), 400),
            ((JSON, ("Content-Length", str(320 * 1024 + 1))), 413),
        ):
            with self.subTest(headers=headers):
                self.assertEqual(self.request("POST", "/v1/dream/spaces", AUTH, *headers)[0], status)
        self.assertEqual(self.request("POST", "/v1/dream/spaces", AUTH, JSON, length, body=b"{{")[0], 400)
        self.store.request.assert_not_called()


if __name__ == "__main__":
    unittest.main()
