import sqlite3
import struct
import tempfile
import unittest
from contextlib import closing
from hashlib import sha256
from pathlib import Path

from dream_embedding import Embeddings
from dreams import DreamStore


VECTOR = (0.6, 0.8) + (0.0,) * 254
PACKED = struct.pack("<256f", *VECTOR)


class SharedVectors(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "dreams.db"
        self.calls = []

    def open(self, model="original"):
        self.engine = Embeddings("https://example.invalid/embed", "test", model)
        self.addCleanup(self.engine.pool.shutdown)
        self.engine.batch = self.batch
        self.store = DreamStore(self.path, None, embeddings=self.engine)

    def batch(self, texts):
        self.calls.append(texts)
        return [VECTOR] * len(texts)

    def execute(self, sql, args=()):
        with self.store._db(write=True) as db:
            db.execute(sql, args)

    def check_index(self, owners, vectors):
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM fact_vectors").fetchone()[0], owners)
            self.assertEqual(db.execute("SELECT count(*) FROM document_vectors").fetchone()[0], vectors)
            self.assertFalse(db.execute("""SELECT 1 FROM document_vectors WHERE NOT EXISTS (
                SELECT 1 FROM vector_owners WHERE vector_id=document_vectors.id)""").fetchone())
            self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())

    def test_cold_lookup_reuse_restart_and_independent_invalidation(self):
        self.open()
        self.execute("INSERT INTO facts(id,text) VALUES ('unit','coast'),('global','coast')")
        self.assertEqual(self.engine.scores("where", ["coast"]), {"coast": 1.0})
        self.check_index(2, 1)
        self.execute("UPDATE facts SET muted=1 WHERE id='unit'")
        self.check_index(1, 1)
        self.execute("UPDATE facts SET muted=0 WHERE id='unit'")
        self.open()
        self.engine.maintain()
        self.assertEqual(self.calls, [["where", "coast"]])
        self.check_index(2, 1)
        self.execute("UPDATE facts SET topic='place' WHERE id='unit'")
        self.check_index(1, 1)
        self.engine.maintain()
        self.assertEqual(self.calls[-1], ["place coast"])
        self.check_index(2, 2)
        self.execute("UPDATE facts SET text='lake' WHERE id='global'")
        self.check_index(1, 1)
        self.execute("DELETE FROM facts WHERE id='unit'")
        self.check_index(0, 0)

    def test_profile_switch_releases_previous_payload(self):
        self.open()
        self.execute("INSERT INTO facts(id,text) VALUES ('left','shared'),('right','shared')")
        self.engine.maintain()
        self.open("different")
        self.assertEqual(self.engine._stored(["shared"]), {})
        self.engine.maintain()
        self.assertEqual(self.calls, [["shared"], ["shared"]])
        self.check_index(2, 1)
        self.open()
        self.assertEqual(self.engine._stored(["shared"]), {})

    def test_revoked_during_request_never_leaves_an_orphan(self):
        self.open()
        self.execute("INSERT INTO facts(id,text) VALUES ('old','coast'),('new','coast'),('lost','lake')")

        def revoke(texts):
            self.execute("DELETE FROM facts WHERE id!='new'")
            return self.batch(texts)

        self.engine.batch = revoke
        self.engine.maintain()
        self.check_index(1, 1)
        self.assertEqual(self.engine._stored(["lake"]), {})

    def legacy(self, conflict=False):
        digest = sha256(b"coast").digest()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.executescript("""
                CREATE TABLE facts(id TEXT PRIMARY KEY, topic TEXT, text TEXT, muted INTEGER DEFAULT 0);
                CREATE TABLE fact_vectors(fact TEXT PRIMARY KEY REFERENCES facts(id) ON DELETE CASCADE,
                    profile BLOB NOT NULL, digest BLOB NOT NULL, vector BLOB NOT NULL CHECK(length(vector)=1024));
                CREATE INDEX vector_digest ON fact_vectors(profile,digest);
                CREATE TRIGGER invalidate_fact_vector AFTER UPDATE OF text,topic,muted ON facts
                    BEGIN DELETE FROM fact_vectors WHERE fact=NEW.id; END;
                INSERT INTO facts(id,topic,text) VALUES ('unit','','coast'),('global','','coast'),('other','','coast');
            """)
            rows = [("global", b"original", digest, PACKED), ("other", b"different", digest, PACKED),
                    ("unit", b"original", digest, bytes(1024) if conflict else PACKED)]
            db.executemany("INSERT INTO fact_vectors VALUES (?,?,?,?)", rows)
        return rows

    def test_legacy_upgrade_preserves_bytes_per_profile_and_reopens(self):
        rows = self.legacy()
        self.open()
        self.open()
        self.check_index(3, 2)
        with self.store._db() as db:
            self.assertEqual([tuple(r) for r in db.execute("SELECT * FROM fact_vectors ORDER BY fact")], rows)
        self.execute("UPDATE facts SET muted=1 WHERE id='other'")
        self.check_index(2, 1)
        self.execute("DELETE FROM facts")
        self.check_index(0, 0)

    def test_conflicting_legacy_payloads_roll_back_without_losing_rows(self):
        rows = self.legacy(conflict=True)
        with self.assertRaises(sqlite3.IntegrityError):
            self.open()
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT * FROM fact_vectors ORDER BY fact").fetchall(), rows)
            db.execute("UPDATE facts SET muted=1 WHERE id='unit'")
            self.assertEqual(db.execute("SELECT count(*) FROM fact_vectors").fetchone()[0], 2)
