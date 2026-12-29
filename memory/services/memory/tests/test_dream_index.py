import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from dream_embedding import Embeddings
from dreams import DAY, DreamStore


class DocumentIndex(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "dreams.db"
        self.space = "chat:unit:unfiled"
        self.calls = []
        self.open()

    def open(self, model="test"):
        self.engine = Embeddings("https://example.org/embed", "test", model)
        self.addCleanup(self.engine.pool.shutdown)
        self.engine.batch = self.batch
        self.store = DreamStore(self.path, None, embeddings=self.engine)

    def batch(self, texts):
        self.calls.append(texts)
        return [(1.,) + (0.,)*255 for _ in texts]

    def update(self, action, **data):
        self.store.request("chat", "update", dict(space=self.space, key="place", action=action, **data))

    def count(self):
        with self.store._db() as db:
            return db.execute("SELECT count(*) FROM fact_vectors").fetchone()[0]

    def test_incremental_reopen_profile_change_mute_and_forget(self):
        self.update("save", text="城西办公")
        self.engine.maintain()
        self.assertEqual(self.calls, [["城西办公"]])
        self.assertEqual(self.count(), 2)  # one paid document, two independently revocable projections
        self.open()
        view = self.store.request("chat", "context", dict(scope="unfiled", query="where do I work"))
        self.assertIn("城西办公", str(view))
        self.assertEqual(self.calls[-1], ["where do I work"])
        self.assertNotIn(b"where do I work", self.path.read_bytes())
        self.open("other-model")
        self.engine.maintain()
        self.assertEqual(self.calls[-1], ["城西办公"])
        self.update("save", text="城东办公")
        self.assertEqual(self.count(), 0)
        self.engine.maintain()
        self.engine.maintain()
        self.assertEqual(self.calls[3:], [["城东办公"]])
        self.update("mute")
        self.assertEqual(self.count(), 0)
        self.update("unmute")
        self.engine.maintain()
        self.assertEqual(self.count(), 2)
        self.update("forget")
        self.assertEqual(self.count(), 0)

    def test_daily_failure_leaves_only_index_gap_no_second_generation(self):
        self.store.generate = Mock(side_effect=[{"items":[dict(key="place", text="工作地点在北岸", refs=["1"])]},
                                                {"select":["1"]}])
        self.store.request("chat", "ingest", dict(scope="unfiled", eventId="first", threadId="t", at=1,
                                                   user="工作地点在北岸", assistant=""))
        self.engine.batch = Mock(side_effect=OSError())
        self.assertEqual(self.store.run_due(2*DAY), 0)
        self.assertEqual(self.count(), 0)
        self.assertIn("北岸", str(self.store.request("chat", "context", dict(scope="unfiled", query="工作地点"))))
        self.open()
        self.assertEqual(self.store.run_due(3*DAY), 0)
        self.assertEqual(self.count(), 2)
        self.assertEqual(self.calls, [["工作地点在北岸"]])

    def test_queued_cold_query_does_not_upload_revoked_text(self):
        self.update("save", text="旧住处")
        self.store.request("chat", "update", dict(space=self.space, key="other", action="save", text="新工作"))
        self.update("forget")
        self.engine.scores("住处与工作", ["旧住处", "新工作"])
        self.assertEqual(self.calls, [["住处与工作", "新工作"]])
        self.assertEqual(self.count(), 2)
        self.engine.scores("住处", ["旧住处"])
        self.assertEqual(len(self.calls), 1)

    def test_inflight_response_cannot_reindex_deleted_document(self):
        self.update("save", text="旧地址")
        def remove(texts):
            self.update("forget")
            return self.batch(texts)
        self.engine.batch = remove
        self.assertFalse(self.store.request("chat", "context", dict(scope="unfiled", query="地址"))["dreams"])
        self.assertEqual(self.count(), 0)

    def test_semantic_previous_surfaces_old_alias_without_sending_assistant_or_keys(self):
        from dreams import _previous, _state
        self.update("save", text="仲夏去海滨度假")
        for i in range(60):
            self.store.request("chat", "update", dict(space=self.space, action="save", key=f"hidden-{i}",
                                                       text=str(i) + "工作"*10))
        def vector(texts):
            self.calls.append(texts)
            return [(1.,0.)+(0.,)*254 if t in ("仲夏去海滨度假", "夏季休闲安排已取消")
                    else (0.,1.)+(0.,)*254 for t in texts]
        self.engine.batch = vector
        self.engine.maintain()
        with self.store._db() as db:
            state = _state(db, self.space)
        changes = [dict(user="夏季休闲安排已取消", assistant="private assistant", at=state[0]["at"]+1)]
        self.assertNotIn("place", [r["key"] for r in _previous(state, changes)])
        self.assertEqual(_previous(state, changes, self.engine)[0]["key"], "place")
        self.assertEqual(self.calls[-1], [changes[0]["user"]])
        self.assertNotIn("hidden-", str(self.calls))

    def test_forget_masks_target_before_remote_lookup_and_rechecks_after_ingest(self):
        self.update("save", text="住所位于红桥")
        self.store.request("chat", "ingest", dict(scope="unfiled", eventId="forget", threadId="t",
                                                   at=2**45, user="请忘掉我的住所。", assistant=""))
        self.assertEqual(self.store.request("chat", "context", dict(scope="unfiled", query="住所"))["dreams"], [])
        self.assertEqual(self.calls, [])
        self.assertEqual(self.store.request("chat", "search", dict(scope="unfiled", query="红桥"))["items"], [])
        self.update("forget")
        self.open()
        self.assertEqual(self.count(), 0)

    def test_no_unfiled_task_promotion_and_no_question_as_preference(self):
        items = [dict(key="role", kind="core", text="用户在学校担任讲师", refs=["1"]),
                 dict(key="task", kind="open", text="待查公交车", refs=["2"]),
                 dict(key="habit", kind="preference", text="每天开车", refs=["3"])]
        self.store.generate = lambda _, p: ({"items":items} if ":unit:" in p["space"] else
                                           {"select":[c["ref"] for c in p["changes"]]})
        for i, msg in enumerate(("用户在学校担任讲师", "待查公交车", "是否每天开车？")):
            self.store.request("chat", "ingest", dict(scope="unfiled", eventId=str(i), threadId="t", at=i,
                                                       user=msg, assistant=""))
        self.assertEqual(self.store.run_due(2*DAY), 0)
        with self.store._db() as db:
            self.assertEqual([tuple(r) for r in db.execute("SELECT kind,key FROM facts WHERE space='chat:global'")],
                             [("fact", "role")])
            self.assertEqual(db.execute("SELECT count(*) FROM facts WHERE kind='open'").fetchone()[0], 1)
            self.assertFalse(db.execute("SELECT 1 FROM facts WHERE key='habit'").fetchone())

    def test_multiple_distinct_quotes_from_one_event_one_source(self):
        from dreams import MissingEvidence, _validate_output
        source = dict(ref="1", user="我住北岸，通勤路线是地铁。", assistant="")
        item = dict(key="trip", text="北岸坐地铁", refs=["1", "1"], quotes=["北岸", "地铁"])
        result, = _validate_output({"items":[item]}, [source], True)
        self.assertEqual(result[2], ["1"])
        for quotes, error in ((["北岸", "公交"], MissingEvidence), (["北岸", "北岸"], ValueError)):
            with self.assertRaises(error):
                list(_validate_output({"items":[dict(item, quotes=quotes)]}, [source], True))

    def test_forget_during_first_batch_prevents_queued_upload(self):
        for i in range(12):
            self.store.request("chat", "update", dict(space="chat:unit:x", key=str(i), action="save", text=f"office {i}"))
        def withdraw(texts):
            for i in range(12):
                if f"office {i}" not in texts:
                    self.store.request("chat", "update", dict(space="chat:unit:x", key=str(i), action="forget"))
            return self.batch(texts)
        self.engine.batch = withdraw
        self.engine.maintain()
        self.assertEqual([len(b) for b in self.calls], [10])
        self.assertEqual(self.count(), 10)
