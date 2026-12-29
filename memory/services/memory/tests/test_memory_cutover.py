"""Dry-run and apply only to per-test, stopped SQLite fixtures."""
from contextlib import closing, redirect_stdout
import io
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest

from dreams import DreamStore


retire = runpy.run_path(str(Path(__file__).resolve().parents[3] / "migrate.py"))["retire"]


class Cutover(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(redirect_stdout(io.StringIO()))

    def old_database(self, name="memory.sqlite3"):
        path = self.root / name
        with closing(sqlite3.connect(path)) as db:
            if name == "memory.sqlite3":
                db.executescript("CREATE TABLE memories(id);CREATE TABLE deleted_memory_sources(scope);")
            else:
                db.executescript("CREATE TABLE spaces(id);CREATE TABLE facts(id);"
                                 "CREATE TABLE pending(id);CREATE TABLE receipts(id);")
        return path

    def test_preview_then_retire_and_restart_preserves_new_store_and_chat(self):
        old = [self.old_database(name) for name in ("memory.sqlite3", "memory.sqlite3.dreams", "memory.sqlite3.topics")]
        old.append(self.root / "memory.sqlite3.dreams-shm")
        old[-1].write_bytes(b"sidecar")
        current = self.root / "dream.sqlite3"
        store = DreamStore(current, None)
        store.request("chat", "update", dict(space="chat:unit:one", action="save", title="活动", content="展览"))
        unrelated = self.root / "chat.sqlite3"
        unrelated.write_bytes(b"must remain")
        preview = retire(self.root)
        self.assertTrue(preview)
        self.assertTrue(all(p.exists() for p in old))
        retire(self.root, preview)
        self.assertFalse(any(p.exists() for p in old))
        self.assertIsNone(retire(self.root))
        self.assertEqual(unrelated.read_bytes(), b"must remain")
        self.assertIn("展览", str(DreamStore(current, None).request("chat", "context", dict(scope="one"))))

    def test_service_does_not_modify_an_old_or_unrelated_file_at_the_new_path(self):
        path = self.old_database()
        before = path.read_bytes()
        with self.assertRaises(ValueError):
            DreamStore(path, None)
        self.assertEqual(path.read_bytes(), before)

    def test_changed_plan_aborts_before_any_deletion(self):
        a = self.old_database()
        preview = retire(self.root)
        b = self.old_database("memory.sqlite3.dreams")
        with self.assertRaises(ValueError):
            retire(self.root, preview)
        self.assertTrue(a.exists() and b.exists())

    def test_mixed_database_never_selected_even_with_matching_name_and_tables(self):
        old = self.old_database()
        with closing(sqlite3.connect(old)) as db:
            db.execute("CREATE TABLE conversations(id)")
        with self.assertRaises(ValueError):
            retire(self.root)
        self.assertTrue(old.exists())

    def test_reject_links_unknown_schemas_and_orphan_sidecars(self):
        with tempfile.TemporaryDirectory(dir=self.root) as d:
            p = Path(d)
            (p / "memory.sqlite3").symlink_to(self.old_database())
            with self.assertRaises(ValueError):
                retire(p)
        with tempfile.TemporaryDirectory(dir=self.root) as d:
            p = Path(d)
            DreamStore(p / "memory.sqlite3", None)
            with self.assertRaises(ValueError):
                retire(p)
        (self.root / "memory.sqlite3.topics-wal").write_bytes(b"orphan")
        with self.assertRaises(ValueError):
            retire(self.root)
