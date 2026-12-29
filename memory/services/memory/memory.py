import argparse
import hashlib
import json
import os
import re
import secrets
import signal
import sqlite3
from contextlib import closing, contextmanager
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unicodedata import normalize
from urllib.parse import urlsplit
from uuid import uuid4

import dream_api


CHAT_SCOPE = "chat"
PRIVATE_SCOPE = "ambient-private"
DEFAULT_ADMIN_ORIGIN = "http://127.0.0.1:8782"
UI_DIR = Path(__file__).with_name("ui") / "dist"
ASSETS = {
    "/": ("index.html", "text/html"),
    "/standalone.js": ("standalone.js", "text/javascript"),
    "/memory-ui.js": ("memory-ui.js", "text/javascript"),
    "/memory-ui.css": ("memory-ui.css", "text/css"),
}
ADMIN_ITEM = re.compile(r"/admin/memories/([a-f0-9]{32})(/disable)?")
BEARER_TOKEN = re.compile(r"[A-Za-z0-9._~+/\-]+=*")
WORDS = re.compile(r"[^\W_]+")
HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\U00020000-\U000323af]+")
UUID_PATTERN = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
CHAT_BRANCH = re.compile(rf"{UUID_PATTERN}/{UUID_PATTERN}")

def search_text(text):
    return normalize("NFKC", text).casefold()


def source_digest(source_ref):
    return hashlib.sha256(source_ref.encode("utf-8")).digest()


class MemoryStore:
    def __init__(self, path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS memories (
                    id TEXT PRIMARY KEY NOT NULL,
                    scope TEXT NOT NULL CHECK (scope IN ('chat', 'ambient-private')),
                    source_ref TEXT NOT NULL,
                    content TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
                    UNIQUE (scope, source_ref)
                )
            """)
            db.execute("""
                CREATE TABLE IF NOT EXISTS deleted_memory_sources (
                    scope TEXT NOT NULL,
                    source_digest BLOB NOT NULL,
                    PRIMARY KEY (scope, source_digest)
                )
            """)

    @contextmanager
    def connect(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.row_factory = sqlite3.Row
            yield db

    def save(self, scope, source_ref, content):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("""
                SELECT 1 FROM deleted_memory_sources WHERE scope = ? AND source_digest = ?
            """, (scope, source_digest(source_ref))).fetchone():
                return None
            db.execute("""
                INSERT INTO memories (id, scope, source_ref, content)
                VALUES (?, ?, ?, ?) ON CONFLICT (scope, source_ref) DO NOTHING
            """, (uuid4().hex, scope, source_ref, content))
            return dict(db.execute("""
                SELECT id, content, source_ref AS sourceRef
                FROM memories WHERE scope = ? AND source_ref = ?
            """, (scope, source_ref)).fetchone())

    def retrieve(self, scope, query, branch=None, include_shared=False):
        query = search_text(query)
        terms = set(WORDS.findall(HAN.sub(" ", query)))
        phrases = set(HAN.findall(query))
        if not terms and not phrases:
            return []

        statement = """
            SELECT id, content, source_ref AS sourceRef
            FROM memories WHERE scope = ? AND enabled = 1
        """
        params = (scope,)
        if branch is not None:
            statement += " AND (source_ref GLOB ?"
            if include_shared:
                statement += " OR source_ref GLOB 'chat-shared:*'"
            statement += ")"
            params += (f"chat:{branch}/*",)
        ranked = []
        with self.connect() as db:
            for item in db.execute(statement, params):
                content = search_text(item["content"])
                score = len(terms.intersection(WORDS.findall(HAN.sub(" ", content))))
                score += sum(phrase in content for phrase in phrases)
                if score:
                    ranked.append((score, dict(item)))
        ranked.sort(key=lambda match: (-match[0], match[1]["sourceRef"]))
        return [item for _, item in ranked[:5]]

    def list_all(self):
        with self.connect() as db:
            return [dict(item, enabled=bool(item["enabled"])) for item in db.execute("""
                SELECT id, scope, content, source_ref AS sourceRef, enabled
                FROM memories ORDER BY scope, source_ref
            """)]

    def disable(self, memory_id):
        with self.connect() as db:
            return db.execute("UPDATE memories SET enabled = 0 WHERE id = ?", (memory_id,)).rowcount > 0

    def delete(self, memory_id):
        with self.connect() as db:
            row = db.execute("DELETE FROM memories WHERE id = ? RETURNING scope, source_ref", (memory_id,)).fetchone()
            if not row:
                return False
            db.execute("""
                INSERT OR IGNORE INTO deleted_memory_sources (scope, source_digest) VALUES (?, ?)
            """, (row["scope"], source_digest(row["source_ref"])))
            return True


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
            if path.startswith("/v1/dream/"):
                self.dream_request(path.removeprefix("/v1/dream/"))
            elif path in ("/v1/memories", "/v1/retrieve", "/v1/retrieve/chat"):
                self.service_request(path)
            elif path in ASSETS or path.startswith("/admin/"):
                self.admin_request(path)
            else:
                raise RequestError(HTTPStatus.NOT_FOUND, "Route not found")
        except RequestError as error:
            self.send_json(error.status, {"error": str(error)})

    def dream_request(self, operation):
        api = self.server.dreams
        if api is None:
            raise RequestError(HTTPStatus.SERVICE_UNAVAILABLE, "Dream service not configured")
        if self.command != "POST":
            raise RequestError(HTTPStatus.METHOD_NOT_ALLOWED, "Use POST")
        role = api.authorize(self.headers.get_all("Authorization", []))
        if not role:
            raise RequestError(HTTPStatus.UNAUTHORIZED, "Dream credential required")
        if operation not in dream_api.COMMON and not (role == "chat" and operation in dream_api.MANAGEMENT):
            raise RequestError(HTTPStatus.FORBIDDEN, "Unavailable operation")
        data = self.read_json(None)
        try:
            dream_api.validate(operation, data)
            if operation == "summary":
                result = api.summarize(data["assistant"])
            else:
                result = api.store.request(role, operation, data)
        except ValueError:
            raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid Dream request") from None
        except KeyError:
            raise RequestError(HTTPStatus.NOT_FOUND, "Unknown Dream item") from None
        except Exception:
            raise RequestError(HTTPStatus.SERVICE_UNAVAILABLE, "Dream request unavailable") from None
        self.send_json(HTTPStatus.OK, result)

    def service_request(self, path):
        if self.command != "POST":
            raise RequestError(HTTPStatus.METHOD_NOT_ALLOWED, "Use POST")
        scope = self.server.service_scope(self.headers.get_all("Authorization", []))
        if scope is None:
            raise RequestError(HTTPStatus.UNAUTHORIZED, "A valid service bearer token is required")

        if path == "/v1/memories":
            data = self.read_json({"content": 8000, "sourceRef": 1024})
            item = self.server.store.save(scope, data["sourceRef"], data["content"])
            if item is None:
                raise RequestError(HTTPStatus.GONE, "This memory source was deleted")
            self.send_json(HTTPStatus.OK, item)
        elif path == "/v1/retrieve/chat":
            data = self.read_json({"query": 4000, "branch": 73, "includeShared": bool})
            if not CHAT_BRANCH.fullmatch(data["branch"]):
                raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid Chat branch")
            items = self.server.store.retrieve(scope, data["query"], data["branch"], data["includeShared"])
            self.send_json(HTTPStatus.OK, {"items": items})
        else:
            data = self.read_json({"query": 4000})
            items = self.server.store.retrieve(scope, data["query"])
            self.send_json(HTTPStatus.OK, {"items": items})

    def admin_request(self, path):
        origins = self.headers.get_all("Origin", [])
        allowed_origin = origins == [self.server.admin_origin]
        allowed_host = self.headers.get_all("Host", []) == [self.server.admin_host]
        if not allowed_host or (not allowed_origin and (origins or self.command != "GET")):
            raise RequestError(HTTPStatus.FORBIDDEN, "Management requires the configured origin")

        if self.command == "GET" and path in ASSETS:
            filename, media_type = ASSETS[path]
            try:
                content = (UI_DIR / filename).read_bytes()
            except FileNotFoundError:
                raise RequestError(HTTPStatus.SERVICE_UNAVAILABLE, "The Memory UI has not been built") from None
            self.send_bytes(HTTPStatus.OK, content, media_type)
            return
        if self.command == "GET" and path == "/admin/memories":
            self.send_json(HTTPStatus.OK, {"items": self.server.store.list_all()})
            return

        match = ADMIN_ITEM.fullmatch(path)
        if match:
            memory_id, disable_suffix = match.groups()
            if self.command == "POST" and disable_suffix:
                changed = self.server.store.disable(memory_id)
            elif self.command == "DELETE" and not disable_suffix:
                changed = self.server.store.delete(memory_id)
            else:
                raise RequestError(HTTPStatus.METHOD_NOT_ALLOWED, "Unsupported management method")
            if changed:
                self.send_bytes(HTTPStatus.NO_CONTENT, b"")
                return
            raise RequestError(HTTPStatus.NOT_FOUND, "Memory not found")
        raise RequestError(HTTPStatus.NOT_FOUND, "Route not found")

    def read_json(self, fields):
        if self.headers.get_content_type() != "application/json":
            raise RequestError(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "Use application/json")
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,8}", lengths[0]):
            raise RequestError(HTTPStatus.BAD_REQUEST, "A valid Content-Length is required")
        length = int(lengths[0])
        if length > (320 if fields is None else 128) * 1024:
            raise RequestError(HTTPStatus.CONTENT_TOO_LARGE, "Request body is too large")
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, RecursionError):
            raise RequestError(HTTPStatus.BAD_REQUEST, "Invalid JSON") from None
        if fields is None:
            return data
        if not isinstance(data, dict) or data.keys() != fields.keys():
            raise RequestError(HTTPStatus.BAD_REQUEST, f"Expected fields: {', '.join(fields)}")
        for name, limit in fields.items():
            value = data[name]
            if limit is bool:
                if not isinstance(value, bool):
                    raise RequestError(HTTPStatus.BAD_REQUEST, f"{name} must be a boolean")
                continue
            if not isinstance(value, str) or not value.strip() or len(value) > limit:
                raise RequestError(HTTPStatus.BAD_REQUEST, f"{name} must be a nonblank string of at most {limit} characters")
            try:
                value.encode("utf-8")
            except UnicodeEncodeError:
                raise RequestError(HTTPStatus.BAD_REQUEST, f"{name} must contain valid Unicode") from None
        return data

    def send_json(self, status, data):
        self.send_bytes(status, json.dumps(data).encode("utf-8"), "application/json")

    def send_bytes(self, status, body, media_type=None):
        self.send_response(status)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'self'; base-uri 'none'")
        if media_type:
            self.send_header("Content-Type", media_type + "; charset=utf-8")
        if status != HTTPStatus.NO_CONTENT:
            self.send_header("Content-Length", str(len(body)))
        if status == HTTPStatus.UNAUTHORIZED:
            self.send_header("WWW-Authenticate", "Bearer")
        self.end_headers()
        if body:
            self.wfile.write(body)


class MemoryServer(ThreadingHTTPServer):
    def __init__(self, address, store, token, admin_origin, dreams=None):
        self.dreams = dreams
        if not BEARER_TOKEN.fullmatch(token):
            raise ValueError("MEMORY_SERVICE_TOKEN must be a nonempty bearer token")
        origin = urlsplit(admin_origin)
        if (
            origin.scheme not in ("http", "https")
            or not origin.hostname
            or origin.username is not None
            or admin_origin != f"{origin.scheme}://{origin.netloc}"
        ):
            raise ValueError("MEMORY_ADMIN_ORIGIN must be an exact browser origin")
        self.store = store
        self.token = token.encode("ascii")
        self.admin_origin = admin_origin
        self.admin_host = origin.netloc
        super().__init__(address, MemoryHandler)

    def service_scope(self, credentials):
        if len(credentials) != 1:
            return None
        scheme, _, token = credentials[0].partition(" ")
        if scheme.lower() == "bearer" and secrets.compare_digest(token.encode("utf-8"), self.token):
            return CHAT_SCOPE
        return None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", nargs="?", default="serve", choices=("serve", "seed-demo"))
    args = parser.parse_args()
    store = MemoryStore(Path(os.environ.get("MEMORY_DB_PATH", "data/memory.sqlite3")))
    if args.command == "seed-demo":
        store.save(CHAT_SCOPE, "demo:shared-source", "Prototype fixture: Chat prefers oat milk.")
        store.save(PRIVATE_SCOPE, "demo:shared-source", "Prototype fixture: Ambient private uses a red notebook.")
        return

    bind = os.environ.get("MEMORY_BIND", "127.0.0.1")
    token = os.environ.get("MEMORY_SERVICE_TOKEN", "")
    origin = os.environ.get("MEMORY_ADMIN_ORIGIN", DEFAULT_ADMIN_ORIGIN)
    try:
        dreams = dream_api.configured_api(store.path, token)
        server = MemoryServer((bind, 8782), store, token, origin, dreams)
    except ValueError as error:
        parser.error(str(error))
    with server:
        print("Memory listening on port 8782", flush=True)
        signal.signal(signal.SIGTERM, signal.default_int_handler)
        stop = dreams.start() if dreams else None
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            if stop:
                stop.set()


if __name__ == "__main__":
    main()
