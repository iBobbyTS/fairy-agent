"""Private Dream HTTP service and liveness probe."""
import argparse
import json
import os
import re
import signal
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import dream_api
from dreams import PreferenceConflict, ProjectConflict


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class MemoryHandler(BaseHTTPRequestHandler):
    timeout = 10

    def do_GET(self):
        self.route()

    def do_POST(self):
        self.route()

    def do_DELETE(self):
        self.route()

    def do_OPTIONS(self):
        self.route()

    def route(self):
        try:
            path = self.path.split("?", 1)[0]
            if path == "/health":
                if self.command != "GET":
                    raise RequestError(HTTPStatus.METHOD_NOT_ALLOWED, "Use GET")
                self.send_json(HTTPStatus.OK, {"ok": True})
            elif path.startswith("/v1/dream/"):
                self.dream_request(path.removeprefix("/v1/dream/"))
            else:
                raise RequestError(HTTPStatus.NOT_FOUND, "Route not found")
        except RequestError as error:
            self.send_json(error.status, {"error": str(error)})

    def dream_request(self, operation):
        api = self.server.dreams
        if self.command != "POST":
            raise RequestError(HTTPStatus.METHOD_NOT_ALLOWED, "Use POST")
        role = api.authorize(self.headers.get_all("Authorization", []))
        if not role:
            raise RequestError(HTTPStatus.UNAUTHORIZED, "Dream credential required")
        if not (operation in dream_api.COMMON or
                role == "chat" and operation in dream_api.MANAGEMENT or
                role == "code" and operation in dream_api.PROJECT or
                (operation == "preferences" or operation in dream_api.VISIBLE) and role in ("chat", "ambient")):
            raise RequestError(HTTPStatus.FORBIDDEN, "Unavailable operation")
        data = self.read_json(operation)
        try:
            dream_api.validate(operation, data)
            if operation == "summary":
                result = api.summarize(data["assistant"])
            else:
                result = api.store.request(role, operation, data)
        except ProjectConflict:
            raise RequestError(HTTPStatus.CONFLICT, "Project assignment no longer current") from None
        except PreferenceConflict:
            raise RequestError(HTTPStatus.CONFLICT, "Dream preferences changed; read again") from None
        except ValueError:
            raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid Dream request") from None
        except KeyError:
            raise RequestError(HTTPStatus.NOT_FOUND, "Unknown Dream item") from None
        except Exception:
            raise RequestError(HTTPStatus.SERVICE_UNAVAILABLE, "Dream request unavailable") from None
        self.send_json(HTTPStatus.OK, result)

    def read_json(self, operation):
        if self.headers.get_content_type() != "application/json":
            raise RequestError(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "Use application/json")
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,8}", lengths[0]):
            raise RequestError(HTTPStatus.BAD_REQUEST, "A valid Content-Length is required")
        length = int(lengths[0])
        limit = 2 * 1024 * 1024 if operation in ("ingest", "summary") else 320 * 1024
        if length > limit:
            raise RequestError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "Request body is too large")
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, RecursionError):
            raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid JSON") from None

    def send_json(self, status, data):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'self'; base-uri 'none'")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if status == HTTPStatus.UNAUTHORIZED:
            self.send_header("WWW-Authenticate", "Bearer")
        self.end_headers()
        self.wfile.write(body)


class MemoryServer(ThreadingHTTPServer):
    def __init__(self, address, dream_api):
        self.dreams = dream_api
        super().__init__(address, MemoryHandler)


def main():
    parser = argparse.ArgumentParser()
    parser.parse_args()
    bind = os.environ.get("MEMORY_BIND", "127.0.0.1")
    path = Path(os.environ.get("DREAM_DB_PATH", "data/dream.sqlite3"))
    try:
        dreams = dream_api.configured_api(path)
        server = MemoryServer((bind, 8782), dreams)
    except ValueError as error:
        parser.error(str(error))
    with server:
        print("Memory listening on port 8782", flush=True)
        signal.signal(signal.SIGTERM, signal.default_int_handler)
        stop = dreams.start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            stop.set()


if __name__ == "__main__":
    main()
