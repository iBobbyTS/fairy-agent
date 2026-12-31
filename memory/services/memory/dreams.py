"""Durable incremental Dreams. The HTTP layer authenticates roles and validates envelopes."""

import hashlib
import hmac
import json
import secrets
import re
import sqlite3
import threading
import time
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from itertools import islice
from pathlib import Path
from uuid import uuid4

from dream_tokens import count as _tokens
import dream_rank
import dream_timeline
import dream_topics as topics
from dream_topics import CREDENTIAL, _normal


DAY = 86_400_000
GLOBAL_SPACES = ("chat:global", "ambient:global")
OTHER_WAIT_SECONDS = 5

SCHEMA = """
CREATE TABLE preferences (
    id INTEGER PRIMARY KEY CHECK (id=1), content TEXT NOT NULL, revision INTEGER NOT NULL
);
INSERT INTO preferences VALUES (1, '', 0);
CREATE TABLE spaces (id TEXT PRIMARY KEY, day INTEGER);
CREATE TABLE receipts (role TEXT, digest BLOB, PRIMARY KEY(role, digest));
CREATE TABLE routes (thread TEXT PRIMARY KEY, destination TEXT);
CREATE TABLE pending (
    id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT, thread TEXT, branch TEXT,
    title TEXT, at INTEGER, user TEXT, assistant TEXT
);
CREATE INDEX pending_space ON pending(space, at);
CREATE INDEX pending_thread ON pending(thread);
CREATE TABLE topics (
    id TEXT PRIMARY KEY, space TEXT, title TEXT, normalized TEXT, content TEXT, at INTEGER,
    timeline TEXT, refresh_at INTEGER, UNIQUE(space, normalized)
);
CREATE TABLE project_tasks (
    space TEXT PRIMARY KEY, device TEXT NOT NULL, task TEXT NOT NULL, expires INTEGER
);
CREATE TABLE changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, target TEXT, child TEXT REFERENCES topics(id) ON DELETE CASCADE,
    UNIQUE(target, child)
);
"""


def _schema(db):
    return db.execute("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").fetchall()


def _check_database(path):
    # Use SQLite’s own stored DDL as the contract, including indexes and constraints.
    with closing(sqlite3.connect(":memory:")) as reference, \
            closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=10)) as db:
        reference.executescript(SCHEMA)
        db.execute("BEGIN")
        if _schema(db) != _schema(reference) or not db.execute("SELECT 1 FROM preferences WHERE id=1").fetchone():
            raise ValueError("DREAM_DB_PATH must name a new or current notebook database")


class ProjectConflict(RuntimeError):
    """The assigned device or project task no longer matches."""


class PreferenceConflict(RuntimeError):
    """A settings page or tool tried to replace a newer instruction."""


def _preferences(db):
    return dict(db.execute("SELECT content,revision FROM preferences WHERE id=1").fetchone())


def validate_preferences(data):
    if not isinstance(data, dict):
        raise ValueError("invalid preferences")
    if not data:
        return None
    if data.keys() != {"content", "revision"} or type(data["revision"]) is not int or not 0 <= data["revision"] < 2**53:
        raise ValueError("invalid preference update")
    value = data["content"]
    if not isinstance(value, str) or len(value) > topics.MAX_BODY or "\x00" in value:
        raise ValueError("invalid preferences")
    return topics.validate_body(value.strip()) if value.strip() else ""


def _change_preferences(db, data, content):
    current = _preferences(db)
    if current["revision"] != data["revision"]:
        raise PreferenceConflict("preferences changed; read again")
    if content != current["content"]:
        db.execute("UPDATE preferences SET content=?,revision=revision+1 WHERE id=1", (content,))
    return _preferences(db)


def local_midnight_ms(at_ms, *, following=False):
    """Server-local calendar boundary, not a fixed offset from the previous day."""
    if hasattr(time, "tzset"):
        time.tzset()  # Reload changes to TZ or /etc/localtime during a long wait.
    year, month, day = time.localtime(at_ms // 1000)[:3]
    if year >= 9999:  # A valid future input can cross datetime.max in local time.
        return int(time.mktime((year, month, day + following, 0, 0, 0, 0, 0, -1))) * 1000
    # Naive timestamp uses local rules at the boundary, including the first
    # occurrence of a repeated midnight and the gap when midnight is skipped.
    midnight = datetime(year, month, day) + timedelta(days=following)
    return int(midnight.timestamp()) * 1000


def _digest(value):
    return hashlib.sha256(value.encode()).digest()


def _visible(role, scope):
    unit = f"{role}:unit:{scope}"
    if role == "chat":
        return ["code:global", "ambient:global", "chat:global"] + ([] if scope == "unfiled" else [unit])
    if role == "ambient":
        return ["chat:global", "code:global", unit, f"ambient:other:{scope}"]
    if role == "code":
        return [unit]
    raise ValueError("invalid role")


def _ensure(db, space):
    db.execute("INSERT OR IGNORE INTO spaces(id) VALUES (?)", (space,))


def _lookup(db, space, title):
    return db.execute("SELECT * FROM topics WHERE space=? AND normalized=?", (space, _normal(title))).fetchone()


# All providers use the same offline meter. The two-message envelope reserves
# role separators, conversation start and the assistant prefix.
DEFAULT_WINDOW = 128_000  # direct, non-projected installations without an explicit override
FRAME_TOKENS = 16


def encode_payload(payload):
    return payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


def input_tokens(system, body):
    return _tokens(system) + _tokens(body) + FRAME_TOKENS


def input_limit(window):
    if type(window) is not int or window <= 0:
        raise ValueError("Invalid model context window")
    return window * 4 // 5


def checked_body(system, payload, window):
    body = encode_payload(payload)
    if input_tokens(system, body) > input_limit(window):
        raise RuntimeError("Dream input over model budget")
    return body


class _ContextBudget:
    """Admit one whole line across the target, never across the hard limit."""
    def __init__(self, target, limit):
        self.target = target
        self.limit = limit
        self.used = 0
        self.text = ""

    @property
    def full(self):
        return self.used >= self.target

    def admit(self, line):
        if self.full:
            return False
        text = self.text + ("\n" if self.text else "") + line
        total = _tokens(text)
        if total > self.limit:
            return False
        self.text = text
        self.used = total
        return True


def _check_size(db, space):
    count, characters = db.execute("SELECT count(*), coalesce(sum(length(content)),0) FROM topics WHERE space=?",
                                   (space,)).fetchone()
    if count > topics.MAX_TOPICS or characters > topics.MAX_SPACE:
        raise ValueError("notebook capacity exceeded")


def _state(db, space):
    return db.execute("""SELECT * FROM topics WHERE space=?
        ORDER BY (title='main') DESC, normalized""", (space,)).fetchall()


def _notify(db, space, key):
    """Queue changed pages for synthesis, not a lineage graph."""
    role, level, *name = space.split(":", 2)
    if level != "unit" or role == "code":
        return
    targets = [role + ":global"]
    _ensure(db, targets[0])
    if role == "ambient":
        targets.extend(r[0] for r in db.execute("SELECT id FROM spaces WHERE id GLOB 'ambient:other:*' AND id!=?",
                                                ("ambient:other:" + name[0],)))
    db.executemany("INSERT OR REPLACE INTO changes(target,child) VALUES (?,?)", ((t, key) for t in targets))


def _put(db, space, title, content, at):
    old = _lookup(db, space, title)
    if old and old["content"] == content:
        return old["id"]
    key = old["id"] if old else uuid4().hex
    db.execute("""INSERT INTO topics(id,space,title,normalized,content,at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET content=excluded.content, at=excluded.at""",
        (key, space, title, _normal(title), content, at))
    if content:
        _notify(db, space, key)
    return key


def _apply(db, space, updates, at):
    for title, content in updates.items():
        if content is None:
            db.execute("DELETE FROM topics WHERE space=? AND normalized=?", (space, _normal(title)))
        else:
            _put(db, space, title, content, at)
    if not space.startswith("code:") and updates:
        # Reserve the main page, even when only a specialist page has material.
        if db.execute("SELECT 1 FROM topics WHERE space=? AND content!=''", (space,)).fetchone():
            if not _lookup(db, space, "main"):
                _put(db, space, "main", "", at)
        else:
            db.execute("DELETE FROM topics WHERE space=? AND title='main'", (space,))
    _check_size(db, space)


def _timeline(db, space, state, now):
    today = datetime.fromtimestamp(now // 1000).date()
    content = dream_timeline.render(state, today)
    if not content:
        db.execute("DELETE FROM topics WHERE space=? AND title=?", (space, topics.TIMELINE))
        return
    key = _put(db, space, topics.TIMELINE, topics.validate_body(content, external=True), now)
    db.execute("UPDATE topics SET timeline=?, refresh_at=? WHERE id=?",
               (state, local_midnight_ms(now, following=True), key))


def _conversations(rows):
    """One entry per thread/branch, not per title: distinct chats can have the same name."""
    def local(row):
        return datetime.fromtimestamp(row["at"] // 1000)
    single = local(rows[0]).date() == local(rows[-1]).date()
    groups = {}
    for row in rows:
        key = row["thread"], row["branch"]
        group = groups.setdefault(key, [])
        stamp = local(row).strftime("%H:%M" if single else "%Y-%m-%d %H:%M")
        group.append([stamp, row["user"], row["assistant"]])
    names = {(row["thread"], row["branch"]): row["title"] for row in rows if row["title"]}
    result = {"date": local(rows[0]).date().isoformat()} if single else {}
    result["conversations"] = [{names.get(k, f"会话{i}"): group} for i, (k, group) in enumerate(groups.items(), 1)]
    return result


def _notebooks(rows):
    books = {}
    for row in rows:
        books.setdefault(row["space"], {})[row["title"]] = row["content"]
    return {"notebooks": list(books.values())}


def _today():
    return datetime.fromtimestamp(time.time()).date()


def _public_projects(db, query):
    # Group public entries only; do not expose repository names or navigation.
    projects = {}
    for row in db.execute("""SELECT * FROM topics WHERE space GLOB 'code:unit:*'
            AND title IN ('项目简介','近期目标','近期时间线') ORDER BY at DESC, id"""):
        item = dict(row)
        if item["title"] == topics.TIMELINE:
            item["content"] = dream_timeline.render(row["timeline"], _today())
        if item["content"]:
            projects.setdefault(row["space"], {})[row["title"]] = item

    wanted = dream_rank.terms(query)

    def relevance(project):
        return len(wanted & dream_rank.terms(" ".join(r["content"] for r in project.values())))

    for index, project in enumerate(sorted(projects.values(), key=relevance, reverse=True), 1):
        for name in ("项目简介", "近期目标", topics.TIMELINE):
            if row := project.get(name):
                row["title"] = f"项目{index} · {name}"
                yield row


def _visible_rows(db, space, query):
    if space == "code:global":
        return _public_projects(db, query)
    rows = {r["title"]: r for r in _state(db, space) if r["content"]}
    if space.startswith("code:unit:"):
        return [rows[k] for k in topics.CODE_TITLES if k in rows]
    return dream_rank.choose(rows.values(), query, local=":unit:" in space)


def _context(db, spaces, query, access=None):
    items, seen = [], set()
    for space in spaces:
        rows = _visible_rows(db, space, query)
        # Whole articles only. External projects share one window.
        budget = _ContextBudget(6800, 6800) if ":unit:" in space else _ContextBudget(3200, 4000)
        lines, selected = [], []
        for row in rows:
            line = f"【{row['title']}】{row['content']}"
            if line not in seen and budget.admit(line):
                lines.append(line)
                selected.append(row)
                seen.add(line)
        grant = access(space, selected) if access else None
        if lines or (grant and grant["create"]):
            text = "\n".join(lines) if lines else "(Empty local notebook.)"
            version = (1 << 52) | (int.from_bytes(_digest(text)[:7]) >> 4)
            items.append(dict(id=space, version=version, text=text))
            if grant:
                items[-1]["access"] = grant
    return {"dreams": items}


def _list(db, data):
    items = []
    for row in _state(db, data["space"]):
        content = dream_timeline.render(row["timeline"], _today()) if row["timeline"] else row["content"]
        if (row["timeline"] and not content) or _normal(data["query"]) not in _normal(row["title"] + " " + content):
            continue
        items.append(dict(id=row["id"], title=row["title"], content=content,
                          updatedAt=datetime.fromtimestamp(row["at"] / 1000, timezone.utc).isoformat()))
    return {"items": items}


class DreamStore:
    def __init__(self, path, generate, *, window=None):
        self.window = window or (lambda: DEFAULT_WINDOW)
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.generate = generate
        self.schedule_changed = threading.Event()
        self._view_key = secrets.token_bytes(32)
        self._lock = threading.Lock()
        self._running = set()
        if self.path.exists() and self.path.stat().st_size:
            _check_database(self.path)
        else:
            with closing(sqlite3.connect(self.path, timeout=10)) as db, db:
                db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA)

    @contextmanager
    def _db(self, write=False):
        with closing(sqlite3.connect(self.path, timeout=10)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db

    def request(self, role, operation, data):
        if role not in ("chat", "ambient", "code"):
            raise ValueError("invalid role")
        if role == "code" and operation in ("project-claim", "project-complete"):
            return self._project(operation, data)
        if operation == "preferences":
            if role not in ("chat", "ambient"):
                raise ValueError("invalid operation")
            content = validate_preferences(data)
            with self._db(write=content is not None) as db:
                if content is None:
                    return _preferences(db)
                return _change_preferences(db, data, content)
        if operation == "context":
            spaces = _visible(role, data["scope"])
            if role == "code" and "editable" in data:
                raise ValueError("invalid operation")
            if role == "ambient":
                self._other(spaces[-1], spaces[-2])
            with self._db() as db:
                if data.get("editable") is True:
                    return self._editable_context(db, role, data)[0]
                return _context(db, spaces, data.get("query", ""))
        if operation == "update-visible" and role in ("chat", "ambient"):
            with self._db(write=True) as db:
                self._update_visible(db, role, data)
            self.schedule_changed.set()
            return {"ok": True}
        if operation == "ingest":
            with self._db(write=True) as db:
                queued = self._ingest(db, role, data)
            if queued:
                self.schedule_changed.set()
            return {"ok": True}
        if role != "chat":
            raise ValueError("invalid operation")
        result = {"ok": True}
        with self._db(write=operation not in ("spaces", "list")) as db:
            if operation == "spaces":
                return {"spaces": [{"id": r[0], "label": r[0]} for r in db.execute("SELECT id FROM spaces ORDER BY id")]}
            if operation == "list":
                return _list(db, data)
            if operation == "update":
                self._update(db, data)
            elif operation in ("move", "detach"):
                self._route(db, data["threadId"], data["scope"] if operation == "move" else None)
            else:
                raise ValueError("invalid operation")
        # Only wake once the new pending inputs and rollups are visible to another connection.
        self.schedule_changed.set()
        return result

    def _editable_context(self, db, role, data):
        scope, query = data["scope"], data.get("query", "")
        targets = {}

        def access(space, rows):
            # Authorize whole admitted rows only, never titles parsed from free-form text.
            # A public project number is query-relative; keep its real source server-side.
            local = space == f"{role}:unit:{scope}" or (role == "chat" and scope == "unfiled" and space == "chat:global")
            create = local and len(rows) == sum(bool(r["content"]) for r in _state(db, space))
            editable = {r["title"]: r for r in rows if not r["timeline"]}
            if not editable and not create:
                return None
            targets[space] = editable
            identity = [role, scope, query, space, create,
                        [(r["id"], r["title"], r["at"], r["content"]) for r in rows]]
            proof = hmac.new(self._view_key, json.dumps(identity).encode(), "sha256").hexdigest()
            return dict(proof=proof, titles=list(editable), create=create)

        return _context(db, _visible(role, scope), query, access), targets

    def _update_visible(self, db, role, data):
        # Repeat selection under the write lock: no list API, no client-supplied source ID,
        # and no overwrite after a content change, projection reorder or delete/recreate.
        context, targets = self._editable_context(db, role, data)
        space, title, action = data["space"], data["title"], data["action"]
        grant = next((v.get("access") for v in context["dreams"] if v["id"] == space), None)
        if not grant or not hmac.compare_digest(grant["proof"].encode(), data["proof"].encode()):
            raise ValueError("unavailable view")
        row = targets[space].get(title)
        if row:
            change = dict(space=row["space"], id=row["id"])
        elif action == "save" and grant["create"]:
            # main may be an empty reserved slot. Normalized aliases cannot replace a page.
            prior = _lookup(db, space, topics.validate_title(title))
            if prior and (prior["content"] or title != "main"):
                raise ValueError("unavailable title")
            change = dict(space=space, title=title)
        else:
            raise ValueError("unavailable title")
        if action in ("save", "correct"):
            change.update(action="save", content=data.get("content"))
        elif action == "forget":
            change.update(action="forget")
        else:
            raise ValueError("invalid action")
        self._update(db, change)

    def _project(self, operation, data):
        space = "code:unit:" + data["scope"]
        device = data["device"]
        with self._db(write=True) as db:
            now = int(time.time() * 1000)
            row = db.execute("SELECT * FROM project_tasks WHERE space=?", (space,)).fetchone()
            if operation == "project-claim":
                # No row: first sighting or a new closed day of project activity.
                # A NULL expiry is a completed receipt, not an expired lease.
                if row and (row["expires"] is None or row["expires"] > now):
                    return {"task": None}
                task = uuid4().hex
                db.execute("INSERT OR REPLACE INTO project_tasks VALUES (?,?,?,?)",
                           (space, device, task, now + 600_000))
                return {"task": task}
            if not row or row["task"] != data["task"] or row["device"] != device:
                raise ProjectConflict
            if row["expires"] is not None:
                overview = topics.validate_body(data["overview"], external=True)
                navigation = topics.validate_body(data["navigation"])
                if re.search(r"(?:^|[\s（(：:])(?:[A-Za-z]:[\\/]|/|\\\\|~[/\\]|\.\.[/\\])", navigation):
                    raise ValueError("expected relative project navigation")
                _ensure(db, space)
                _apply(db, space, {"项目简介": overview, "目录导航": navigation}, now)
                db.execute("UPDATE project_tasks SET expires=NULL WHERE space=?", (space,))
            return {"ok": True}

    @staticmethod
    def _ingest(db, role, data):
        if not (data["user"].strip() or data["assistant"].strip()):
            raise ValueError("empty input")
        if not 0 <= data["at"] < 253402300799999:
            raise ValueError("invalid timestamp")
        if not db.execute("INSERT OR IGNORE INTO receipts VALUES (?,?)",
                          (role, _digest(data["eventId"]))).rowcount:
            return
        thread = data["threadId"]
        space = f'{role}:unit:{data["scope"]}'
        if role == "chat":
            route = db.execute("SELECT destination FROM routes WHERE thread=?", (thread,)).fetchone()
            if route:
                space = route[0]
                if space is None:
                    return
        _ensure(db, space)
        db.execute("""INSERT INTO pending(space,thread,branch,title,at,user,assistant)
                      VALUES (?,?,?,?,?,?,?)""", (space, thread, data.get("branchId", ""),
                      data.get("conversationTitle", ""), data["at"], data["user"], data["assistant"]))
        return True

    @staticmethod
    def _update(db, data):
        space, action = data["space"], data["action"]
        title, topic_id = data.get("title"), data.get("id")
        if title is not None:
            title = topics.validate_title(title)
        if topic_id is not None:
            if title is not None:
                raise ValueError("identify by id or title, not both")
            topic = db.execute("SELECT * FROM topics WHERE space=? AND id=?", (space, topic_id)).fetchone()
            if not topic:
                raise KeyError("unknown topic")
        elif title:
            topic = _lookup(db, space, title)
        else:
            raise ValueError("missing title or id")
        if action == "forget":
            if not topic:
                raise KeyError("unknown topic")
            content = None
        elif action == "save":
            if not topic and not re.fullmatch(r"(?:chat|ambient):(?:unit:[^\x00-\x1f\x7f-\x9f]{1,200}|global)", space):
                raise ValueError("invalid destination")
            if space.startswith("code:") and topic["title"] == topics.TIMELINE:
                raise ValueError("automatic timeline")
            external = space.startswith("code:") and topic["title"] != "目录导航"
            content = topics.validate_body(data.get("content"), external=external)
        else:
            raise ValueError("invalid action")
        _ensure(db, space)
        name = topic["title"] if topic else title
        now = time.time_ns() // 1_000_000
        _apply(db, space, {name: content}, now)
        if space == "chat:unit:unfiled" and content and not _lookup(db, "chat:global", name):
            # Explicit saves from the unfiled inbox should be available immediately.
            _apply(db, "chat:global", {name: content}, now)

    @staticmethod
    def _route(db, thread, scope):
        target = "chat:unit:" + scope if scope is not None else None
        if target:
            previous = db.execute("SELECT destination FROM routes WHERE thread=?", (thread,)).fetchone()
            if previous and previous[0] is None:
                raise KeyError("detached thread")
            _ensure(db, target)
            db.execute("UPDATE pending SET space=? WHERE thread=? AND space GLOB 'chat:unit:*'", (target, thread))
        else:
            db.execute("DELETE FROM pending WHERE thread=? AND space GLOB 'chat:unit:*'", (thread,))
        db.execute("INSERT OR REPLACE INTO routes VALUES (?,?)", (thread, target))

    def next_due_ms(self):
        """First local midnight after both oldest input and last completed cutoff."""
        # Global changes with no prior pass are immediately due. Probe pending_space
        # for each oldest input; ambient:other remains strictly on demand.
        with self._db() as db:
            anchor = db.execute("""
                SELECT min(anchor) FROM (
                    SELECT max((SELECT min(at) FROM pending WHERE space=s.id),
                               coalesce(s.day, -1)) AS anchor
                    FROM spaces s
                    UNION ALL
                    SELECT coalesce(s.day, -1) FROM spaces s
                    WHERE s.id IN (?, ?) AND EXISTS (
                        SELECT 1 FROM changes WHERE target=s.id
                    )
                )
            """, GLOBAL_SPACES).fetchone()[0]
            refresh = db.execute("SELECT min(refresh_at) FROM topics").fetchone()[0]
        due = None if anchor is None else (0 if anchor == -1 else local_midnight_ms(anchor, following=True))
        return min((d for d in (due, refresh) if d is not None), default=None)

    def run_due(self, now_ms, *, force=False):
        """Run closed local days, including late arrivals. Return the number of incomplete spaces."""
        try:
            return self._run_due(now_ms, force)
        finally:
            if force:
                self.schedule_changed.set()

    def _run_due(self, now_ms, force):
        day = local_midnight_ms(now_ms)
        cutoff = 253402300800000 if force else day
        with self._db() as db:
            units = dict(db.execute("""
                SELECT space, max(p.id) FROM pending p JOIN spaces s ON s.id=p.space
                WHERE at<? AND (? OR s.day IS NULL OR s.day<?) GROUP BY space ORDER BY space
            """, (cutoff, force, day)))
            # A project can have a week to close even if Sunday was silent. Coalesce
            # this deadline with pending work instead of making two Monday calls.
            for row in db.execute("SELECT space FROM topics WHERE refresh_at<=?", (now_ms,)):
                units.setdefault(row["space"], 0)
        failed = set()
        for space, watermark in units.items():
            if not self._run(space, now_ms, cutoff, watermark):
                failed.add(space)
        # Take a fresh snapshot after *all* units. Never publish a partial role on a failed day.
        with self._db() as db:
            targets = db.execute("""
                SELECT DISTINCT target FROM changes JOIN spaces ON spaces.id=target
                WHERE target IN (?, ?)
                AND (? OR day IS NULL OR day<?) ORDER BY target
            """, (*GLOBAL_SPACES, force, day)).fetchall()
        for (target,) in targets:
            if not any(s.startswith(target.split(":")[0] + ":unit:") for s in failed):
                if not self._run(target, now_ms):
                    failed.add(target)
        return len(failed)

    def _other(self, target, own):
        with self._db(write=True) as db:
            if not db.execute("SELECT 1 FROM spaces WHERE id=?", (target,)).fetchone():
                _ensure(db, target)
                db.execute("""
                    INSERT INTO changes(target, child) SELECT ?, id FROM topics
                    WHERE space GLOB 'ambient:unit:*' AND space!=? AND content!=''
                """, (target, own))
            if not db.execute("SELECT 1 FROM changes WHERE target=?", (target,)).fetchone():
                return
        worker = threading.Thread(target=self._run, args=(target, int(time.time() * 1000)), daemon=True)
        worker.start()
        worker.join(OTHER_WAIT_SECONDS)

    def _organize(self, system, payload, timeline, today, final):
        code = timeline is not None
        weekly = "weeksToSummarize" in payload
        for attempt in range(2):
            if attempt:
                system += "\n请修正输出格式或容量，仍按上述格式返回完整的变化篇章。"
                checked_body(system, payload, self.window())
            result = self.generate(system, payload)
            try:
                updates = topics.validate(result, code, weekly)
                books = payload["previous"] | updates
                text = [v for v in books.values() if v is not None]
                if len(text) > topics.MAX_TOPICS or sum(map(len, text)) > topics.MAX_SPACE:
                    raise ValueError("notebook capacity exceeded")
                state = None
                if code:
                    state = dream_timeline.merge(timeline, result["events"], payload.get("date"), today,
                                                 summaries=result["weeklySummaries"] if weekly else None, final=final)
                return updates, state
            except (ValueError, TypeError, KeyError):
                if attempt:
                    raise

    def _run(self, space, now_ms, cutoff=None, watermark=None):
        day = None if space.startswith("ambient:other:") else local_midnight_ms(now_ms)
        today = datetime.fromtimestamp(now_ms // 1000).date()
        code = space.startswith("code:")
        with self._lock:
            if space in self._running:
                return False
            self._running.add(space)
        try:
            # Snapshot policy once for this pass. No model call holds a write lock.
            with self._db() as db:
                policy = "" if code else _preferences(db)["content"]
            system = topics.instruction(space, policy)
            if code:
                system += dream_timeline.SYSTEM
            while True:
                with self._db() as db:
                    entries = _state(db, space)
                    previous = {} if code else {"main": ""}
                    timeline = "" if code else None
                    for row in entries:
                        if code and row["title"] == topics.TIMELINE:
                            timeline = row["timeline"]
                        elif not code or row["title"] == "近期目标":
                            previous[row["title"]] = row["content"]
                    rows, payload, final = self._fit(db, space, cutoff, watermark, system, previous, timeline, today)
                weekly = "weeksToSummarize" in payload
                if not rows and not code:
                    return True
                if not rows and not weekly:
                    updates, state = {}, dream_timeline.merge(timeline, [], None, today)
                else:
                    prompt = system + (dream_timeline.WEEKLY if weekly else "")
                    if not rows:
                        checked_body(prompt, payload, self.window())
                    try:
                        updates, state = self._organize(prompt, payload, timeline, today, final)
                    except Exception:
                        return False  # no consumption on provider or formatting failure
                with self._db(write=True) as db:
                    if cutoff is not None:
                        db.executemany("DELETE FROM pending WHERE id=?", ((r["id"],) for r in rows))
                    else:
                        db.executemany("DELETE FROM changes WHERE id=?", ((r["id"],) for r in rows))
                    _apply(db, space, updates, now_ms)
                    if state is not None:
                        _timeline(db, space, state, now_ms)
                    if not rows:
                        return True
                    if final:
                        if code:
                            # Coalesce activity until a device has published the previous refresh.
                            db.execute("DELETE FROM project_tasks WHERE space=? AND expires IS NULL", (space,))
                        db.execute("UPDATE spaces SET day=? WHERE id=?", (day, space))
                        return True
        except (ValueError, RuntimeError):
            return False
        finally:
            with self._lock:
                self._running.remove(space)

    def _fit(self, db, space, cutoff, watermark, system, previous, timeline, today):
        """Use the same serialized input and instructions as the actual model call."""
        if cutoff is None:
            source = db.execute("""SELECT c.id, f.space, f.title, f.content
                FROM changes c JOIN topics f ON f.id=c.child WHERE c.target=?
                ORDER BY f.space, f.normalized""", (space,))
        else:
            source = db.execute("""SELECT * FROM pending WHERE space=? AND at<? AND id<=?
                                   ORDER BY at, id""", (space, cutoff, watermark))
        rows = list(islice(source, 65))
        if not rows:
            payload = {}
            if timeline is not None:
                payload = dict(previous={}, conversations=[])
                payload.update(dream_timeline.context(timeline, payload, today, final=True))
            return [], payload, True
        budget = input_limit(self.window())

        def candidate(n, last):
            grouped = _notebooks(rows[:n]) if cutoff is None else _conversations(rows[:n])
            payload = dict(previous=previous, **grouped)
            if timeline is not None:
                payload.update(dream_timeline.context(timeline, payload, today, final=last))
            prompt = system + (dream_timeline.WEEKLY if "weeksToSummarize" in payload else "")
            return payload if input_tokens(prompt, encode_payload(payload)) <= budget else None

        # Read ahead by growing blocks, then bisect only the overflowing block.
        low, high = 0, 64
        accepted = None
        while True:
            n = min(high, len(rows))
            final = len(rows) == n
            data = candidate(n, final)
            if data is None:
                high = n
                break
            if final:
                return rows, data, True
            accepted, low, high = data, n, n * 2
            rows.extend(islice(source, high + 1 - len(rows)))
        while high - low > 1:
            mid = (low + high) // 2
            data = candidate(mid, False)
            if data is None:
                high = mid
            else:
                low, accepted = mid, data
        if not low:
            raise ValueError("One change exceeds the configured input budget")
        return rows[:low], accepted, False
