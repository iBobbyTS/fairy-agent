"""Optional OpenAI-compatible Dream embeddings. Persist only active document vectors."""
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
from hashlib import sha256
from http.client import HTTPSConnection, HTTPException
import json
import math
import struct
import sys
import threading
import time
from urllib.parse import urlsplit


def _digest(text):
    return sha256(text.encode()).digest()


def _unit(values):
    if (not isinstance(values, list) or len(values) != 256 or
            not all(type(x) in (int, float) and math.isfinite(x) for x in values)):
        raise ValueError("Invalid embedding")
    norm = math.hypot(*values)
    if not norm or not math.isfinite(norm):
        raise ValueError("Invalid norm")
    return tuple(x / norm for x in values)


def install_index(db):
    """Install or upgrade the document index inside DreamStore's write transaction."""
    current = db.execute("SELECT type FROM sqlite_master WHERE name='fact_vectors'").fetchone()
    if current and current[0] == "view":
        return
    if not db.in_transaction:
        raise RuntimeError("Index installation requires a transaction")
    if current:
        # Stage live rows so the replacement can reuse the old table's pages.
        # Do not use executescript: its implicit commit would break rollback.
        db.execute("""CREATE TEMP TABLE legacy_vectors AS
                      SELECT fact,profile,digest,vector FROM fact_vectors
                      JOIN facts ON fact=id WHERE muted=0""")
        db.execute("DROP TRIGGER IF EXISTS invalidate_fact_vector")
        db.execute("DROP TABLE fact_vectors")

    db.execute("""CREATE TABLE document_vectors (
        id INTEGER PRIMARY KEY, profile BLOB NOT NULL, digest BLOB NOT NULL,
        vector BLOB NOT NULL CHECK(length(vector)=1024), UNIQUE(profile,digest))""")
    db.execute("""CREATE TABLE vector_owners (
        fact TEXT PRIMARY KEY REFERENCES facts(id) ON DELETE CASCADE,
        vector_id INTEGER NOT NULL REFERENCES document_vectors(id)) WITHOUT ROWID""")
    db.execute("CREATE INDEX owners_by_vector ON vector_owners(vector_id)")
    if current:
        # Conflicting bytes for one key must roll back, not silently pick a winner.
        db.execute("""INSERT INTO document_vectors(profile,digest,vector)
                      SELECT DISTINCT profile,digest,vector FROM legacy_vectors""")
        db.execute("""INSERT INTO vector_owners(fact,vector_id)
                      SELECT fact,id FROM legacy_vectors JOIN document_vectors USING(profile,digest)""")
        db.execute("DROP TABLE temp.legacy_vectors")

    db.execute("""CREATE VIEW fact_vectors AS SELECT fact,profile,digest,vector
                  FROM vector_owners JOIN document_vectors ON vector_id=id""")
    db.execute("""CREATE TRIGGER invalidate_fact_vector AFTER UPDATE OF text,topic,muted ON facts
                  WHEN OLD.text IS NOT NEW.text OR OLD.topic IS NOT NEW.topic OR NEW.muted
                  BEGIN DELETE FROM vector_owners WHERE fact=NEW.id; END""")
    db.execute("""CREATE TRIGGER release_fact_vector AFTER DELETE ON vector_owners
                  BEGIN DELETE FROM document_vectors WHERE id=OLD.vector_id
                  AND NOT EXISTS (SELECT 1 FROM vector_owners WHERE vector_id=OLD.vector_id); END""")


class Embeddings:
    """One keep-alive lane per deployment. Background fill yields between batches."""
    def __init__(self, endpoint, key, model):
        url = urlsplit(endpoint)
        if (url.scheme != "https" or not url.hostname or url.username is not None or url.password is not None
                or url.query or url.fragment or not key or not model):
            raise ValueError("Choose a trusted HTTPS embedding endpoint, key and model")
        self.connection = HTTPSConnection(url.hostname, url.port, timeout=8)
        self.path = url.path or "/"
        self.key = key
        self.model = model
        self.profile = _digest(json.dumps([endpoint, model, 256, "topic-text-v1"]))
        self.database = None
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="dream-embedding")
        self.slot = threading.BoundedSemaphore(2)
        self.cache = OrderedDict()
        self.retry_at = 0
        self.last_use = 0
        self.usage = 0
        self.filling = False

    def batch(self, texts):
        if not 1 <= len(texts) <= 10:
            raise ValueError("Expected one to ten inputs")
        body = json.dumps(dict(input=texts, model=self.model, dimensions=256, encoding_format="float")).encode()
        self.connection.request("POST", self.path, body, {"Authorization": "Bearer " + self.key,
                                                          "Content-Type": "application/json"})
        with self.connection.getresponse() as response:
            if response.status != 200:
                raise ValueError("Embedding request failed")
            result = json.load(response)
        self.usage += result.get("usage", {}).get("total_tokens", 0)
        rows = sorted(result["data"], key=lambda row: row["index"])
        if [row["index"] for row in rows] != list(range(len(texts))):
            raise ValueError("Incomplete embedding batch")
        return [_unit(row["embedding"]) for row in rows]

    def _request(self, texts):
        if time.monotonic() < self.retry_at:
            return []
        try:
            if self.last_use and time.monotonic() - self.last_use > 30:
                self.connection.close()  # Avoid sending a cold query on an idle TLS socket.
            result = self.batch(texts)
            self.last_use = time.monotonic()
            return result
        except (HTTPException, OSError, KeyError, ValueError, TypeError, AttributeError, OverflowError):
            self.connection.close()
            self.retry_at = time.monotonic() + 30
            print("Dream embeddings unavailable; using local retrieval", file=sys.stderr, flush=True)
            return []

    def bind(self, database):
        self.database = database

    def _stored(self, texts):
        if not self.database:
            return {t: self.cache[_digest(t)] for t in texts if _digest(t) in self.cache}
        wanted = {_digest(t): t for t in texts}
        result = {}
        with self.database() as db:
            keys = list(wanted)
            for i in range(0, len(keys), 500):
                batch = keys[i:i+500]
                slots = ",".join("?" for _ in batch)
                rows = db.execute(f"""SELECT digest, vector FROM document_vectors
                    WHERE profile=? AND digest IN ({slots})""", (self.profile, *batch))
                for key, data in rows:
                    result[wanted[key]] = struct.unpack("<256f", data)
        return result

    def _remember(self, texts, vectors):
        if not self.database:
            for text, vector in zip(texts, vectors):
                self.cache[_digest(text)] = vector
                if len(self.cache) > 4096:
                    self.cache.popitem(last=False)
            return
        # Re-read after HTTPS: deleted, edited or muted rows cannot be resurrected.
        from dream_rank import document
        encoded = {t: (_digest(t), struct.pack("<256f", *v)) for t, v in zip(texts, vectors)}
        if not encoded:
            return
        with self.database(write=True) as db:
            for row in self._missing(db):
                text = document(row)
                if text not in encoded:
                    continue
                digest, data = encoded[text]
                # Explicitly release a previous profile: REPLACE may skip delete triggers.
                db.execute("DELETE FROM vector_owners WHERE fact=?", (row["id"],))
                db.execute("""INSERT INTO document_vectors(profile,digest,vector) VALUES (?,?,?)
                              ON CONFLICT(profile,digest) DO NOTHING""", (self.profile, digest, data))
                db.execute("""INSERT INTO vector_owners(fact,vector_id)
                              SELECT ?,id FROM document_vectors WHERE profile=? AND digest=?""",
                           (row["id"], self.profile, digest))

    def _missing(self, db):
        return db.execute("""SELECT id,topic,text FROM facts WHERE muted=0 AND NOT EXISTS (
            SELECT 1 FROM fact_vectors WHERE fact=facts.id AND profile=?) ORDER BY id""", (self.profile,)).fetchall()

    def _maintain(self, texts):
        # A mute/forget may have committed while another batch was in flight.
        from dream_rank import document
        with self.database() as db:
            active = {document(r) for r in self._missing(db)}
        batch = [t for t in texts if t in active]
        known = self._stored(batch)
        missing = [t for t in batch if t not in known]
        if missing:
            vectors = self._request(missing)
            if not vectors:
                return False
            known.update(zip(missing, vectors))
        self._remember(known, known.values())
        return True

    def neighbors(self, queries, documents):
        """Consolidation only. No persisted queries, assistants, lookup keys or source metadata."""
        def compare():
            known = self._stored(documents)
            if not known:
                return {}
            vectors = self._request(queries)
            if not vectors:
                return {}
            return {text: max(sum(x*y for x, y in zip(q, v)) for q in vectors)
                    for text, v in known.items()}
        return self.pool.submit(compare).result() if queries else {}

    def maintain(self):
        # Consolidation is not on the interactive request path. A provider failure
        # leaves a durable gap, not a failed day or a second generation.
        from dream_rank import document
        with self.database() as db:
            texts = list(dict.fromkeys(document(r) for r in self._missing(db)))
        for i in range(0, len(texts), 10):
            # Yield to interactive lookups between batches, including during upgrades.
            if not self.pool.submit(self._maintain, texts[i:i+10]).result():
                break

    def _fill(self, remaining):
        if self.database:
            from dream_rank import document
            with self.database() as db:
                active = {document(r) for r in self._missing(db)}
            remaining = [t for t in remaining if t in active]
        batch = remaining[:10]
        if batch and (vectors := self._request(batch)):
            self._remember(batch, vectors)
            if len(remaining) > 10:
                self.pool.submit(self._fill, remaining[10:])
                return
        self.filling = False

    def _lookup(self, query, documents):
        known = self._stored(documents)
        missing = [text for text in documents if text not in known]
        if missing and self.database:
            # A cold interactive lookup can sit behind maintenance. Do not upload
            # text revoked between the visibility snapshot and this worker slot.
            from dream_rank import document
            with self.database() as db:
                active = {document(r) for r in self._missing(db)}
            missing = [text for text in missing if text in active]
            if not known and not missing:
                return {}
        vectors = self._request([query, *missing[:9]])
        if not vectors:
            return {}
        self._remember(missing[:9], vectors[1:])
        known.update(zip(missing[:9], vectors[1:]))
        if len(missing) > 9 and not self.filling:
            self.filling = True
            self.pool.submit(self._fill, missing[9:4096])
        return {text: sum(x*y for x, y in zip(vectors[0], vec)) for text, vec in known.items()}

    def scores(self, query, documents):
        if not documents or not self.slot.acquire(blocking=False):
            return {}
        job = self.pool.submit(self._lookup, query, documents)
        job.add_done_callback(lambda _: self.slot.release())
        try:
            return job.result(timeout=2.1)  # Include a cold TLS handshake; clients allow 2.5 s.
        except FutureTimeout:
            job.cancel()
            return {}
