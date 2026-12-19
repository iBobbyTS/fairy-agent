"""Private, single-owner Dream transport and scheduled model calls."""
import hashlib
import json
import os
import re
import secrets
import sys
import threading
import time
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class DreamModel:
    def __init__(self, endpoint, model, key):
        url = urlsplit(endpoint)
        if not (url.hostname and model and key) or url.username or url.password or url.fragment or url.query:
            raise ValueError("Set a Dream model, endpoint and key without URL credentials")
        if url.scheme != "https" and not (url.scheme == "http" and url.hostname in {"localhost", "127.0.0.1", "::1"}):
            raise ValueError("Use HTTPS or a loopback Dream model endpoint")
        self.endpoint = endpoint
        self.model = model
        self.key = key

    def __call__(self, system, payload):
        data = {"model": self.model, "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
        ], "response_format": {"type": "json_object"}, "max_tokens": 4096}
        if self.model.startswith("deepseek-"):
            data["thinking"] = {"type": "disabled"}
        session = hashlib.sha256(payload["space"].encode()).hexdigest()
        request = Request(self.endpoint, json.dumps(data, ensure_ascii=False).encode(), headers={
            "Authorization": "Bearer " + self.key, "Content-Type": "application/json",
            "User-Agent": "Fairy-Memory/1.0", "x-opencode-session": "dream-" + session,
        })
        with build_opener(NoRedirect).open(request, timeout=45) as response:
            result = json.loads(response.read(1024 * 1024))
        choice = result["choices"][0]
        if choice.get("finish_reason") != "stop":
            raise RuntimeError("Incomplete Dream generation")
        answer = json.loads(choice["message"]["content"])
        if not isinstance(answer, dict):
            raise RuntimeError("Expected a Dream object")
        return answer


class ModelUnavailable(RuntimeError):
    """The read-only model projection cannot be used for this pass."""


PROJECTION_FIELDS = ("revision", "url", "model", "apiKey")


def _projected_model(path):
    try:
        with open(path, encoding="utf-8") as stream:
            config = json.load(stream)
    except (OSError, ValueError):
        raise ModelUnavailable("projection file is unreadable or not valid JSON") from None
    if not isinstance(config, dict) or any(
            not isinstance(config.get(field), str) or not config[field].strip()
            for field in PROJECTION_FIELDS):
        raise ModelUnavailable("projection fields must be non-empty strings")
    try:
        return DreamModel(config["url"], config["model"], config["apiKey"])
    except ValueError:
        raise ModelUnavailable("projection model configuration is invalid") from None


class ProjectionDreamModel:
    def __init__(self, path):
        self.path = path

    def __call__(self, system, payload):
        try:
            model = _projected_model(self.path)
        except ModelUnavailable as error:
            print(f"Dream model unavailable: {error}", file=sys.stderr, flush=True)
            raise
        return model(system, payload)


# No operation lets a client choose a producer role or supply generated snapshots.
COMMON = {"context": {"scope"}, "ingest": {"scope", "eventId", "threadId", "at", "user", "assistant"},
          "search": {"scope", "query"}}
MANAGEMENT = {"move": {"threadId", "scope"}, "detach": {"threadId"}, "spaces": set(),
              "list": {"space", "page", "query"}, "update": {"space", "action"}}
EXTRA = {"ingest": {"branchId", "messageId"},
         "update": {"key", "id", "text", "threadId", "branchId", "messageId"}}
LIMIT = {"scope": 200, "query": 300, "user": 12000, "assistant": 12000, "text": 2000}
CREDENTIAL = re.compile(
    r"(?i)\b(?:bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{16,}|"
    r"(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*\S+)"
)


def validate(operation, data):
    required = (COMMON | MANAGEMENT)[operation]
    if not isinstance(data, dict) or not required <= data.keys() <= required | EXTRA.get(operation, set()):
        raise ValueError("Incorrect fields")
    if operation == "update":
        if data["action"] not in ("save", "forget", "mute", "unmute") or not (data.get("id") or data.get("key")):
            raise ValueError("Incorrect mutation")
        if (data["action"] == "save") != ("text" in data):
            raise ValueError("Expected text only for save")
    for field, value in data.items():
        if field in ("at", "messageId", "page"):
            cap = 100000 if field == "page" else 2**53 - 1
            if type(value) is not int or not (int(field == "page") <= value <= cap):
                raise ValueError("Invalid number")
            continue
        if not isinstance(value, str) or len(value) > LIMIT.get(field, 256) or "\x00" in value:
            raise ValueError("Invalid string")
        value.encode("utf-8")
        if field in ("user", "assistant", "text"):
            data[field] = CREDENTIAL.sub("[redacted]", value)
        elif not value.isprintable():
            raise ValueError("Control characters")
        if not value.strip() and field not in ("user", "assistant") and not (operation == "list" and field == "query"):
            raise ValueError("Blank value")
    if operation == "ingest" and not (data["user"].strip() or data["assistant"].strip()):
        raise ValueError("Missing evidence")


RETRY_SECONDS = 5 * 60


class _RefreshStop(threading.Event):
    def __init__(self, changed):
        super().__init__()
        self.changed = changed

    def set(self):
        super().set()
        self.changed.set()


class DreamAPI:
    def __init__(self, store, tokens, legacy_token):
        self.store = store
        self.tokens = {}
        used = {legacy_token}
        for role, token in tokens.items():
            if token:
                if token in used or not re.fullmatch(r"[A-Za-z0-9._~+/=-]{24,}", token):
                    raise ValueError("Use distinct private Dream tokens of at least 24 characters")
                self.tokens[role] = ("Bearer " + token).encode()
                used.add(token)

    def authorize(self, headers):
        if len(headers) == 1:
            for role, credential in self.tokens.items():
                if secrets.compare_digest(credential, headers[0].encode()):
                    return role
        return None

    def start(self):
        changed = self.store.schedule_changed
        stop = _RefreshStop(changed)

        def schedule():
            while True:
                # Clear before checking stop and reading SQLite. A commit (or stop)
                # during that snapshot then stays signalled through the wait.
                changed.clear()
                if stop.is_set():
                    return
                try:
                    due = self.store.next_due_ms()
                    now = int(time.time() * 1000)
                    if due is None or due > now:
                        timeout = None if due is None else min((due - now) / 1000, threading.TIMEOUT_MAX)
                        changed.wait(timeout)
                        continue
                    if stop.is_set():
                        return
                    if not self.store.run_due(now):
                        continue
                except Exception:
                    pass  # Do not log private input, model output or configuration.
                print("Dream update pending; retrying later", file=sys.stderr, flush=True)
                # Re-read all committed work after backoff; writes must not bypass it.
                if stop.wait(RETRY_SECONDS):
                    return

        threading.Thread(target=schedule, name="dream-refresh", daemon=True).start()
        return stop


def configured_api(memory_path, legacy_token):
    tokens = {role: os.getenv(f"DREAM_{role.upper()}_TOKEN") for role in ("chat", "code", "ambient")}
    if not any(tokens.values()):
        return None
    from dreams import DreamStore

    projection = os.environ.get("MEMORY_MODEL_PROJECTION")
    if projection is not None:
        model = ProjectionDreamModel(projection)
    else:
        model = DreamModel(os.getenv("DREAM_API_URL", ""), os.getenv("DREAM_MODEL", ""), os.getenv("DREAM_API_KEY", ""))
    store = DreamStore(memory_path.with_name(memory_path.name + ".dreams"), model)
    return DreamAPI(store, tokens, legacy_token)
