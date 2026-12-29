"""Regressions for time, claim provenance and atomic coverage of daily Dream events."""
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from dreams import DAY, DreamStore


class Integrity(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "memory.sqlite"
        self.unit = "chat:unit:studio"
        self.store = DreamStore(self.path, self.generate)
        self.calls = []

    def generate(self, prompt, payload):
        changes = payload["changes"]
        if payload["space"] != self.unit:
            return {"items": [dict(title=c["title"], kind="core", content=c["content"], refs=[c["ref"]])
                              for c in changes]}
        self.calls.append(changes)
        return self.response(changes)

    def add(self, i, user, at=None, assistant=""):
        self.store.request("chat", "ingest", dict(scope="studio", threadId="alpha", branchId="original",
            eventId=str(i), messageId=i, at=i * DAY + 100 if at is None else at, user=user, assistant=assistant))

    def current(self, query=""):
        return [d["text"] for d in self.store.request("chat", "context", dict(scope="studio", query=query))["dreams"]]

    def put(self, i, user, title, value, **options):
        self.add(i, user)
        self.response = lambda _: {"items": [dict(title=title, content=value, quotes=[user], refs=["1"], **options)]}
        self.assertEqual(self.store.run_due((i + 1) * DAY), 0)

    def test_return_replaces_sources_but_replay_before_forget_is_blocked(self):
        title = "仓库地点"
        self.put(1, "仓库在西岸", title, "仓库在西岸")
        self.put(2, "仓库迁往南岸", title, "仓库在南岸")
        self.put(3, "仓库已迁回西岸", title, "仓库在西岸")
        self.store = DreamStore(self.path, self.generate)
        self.assertEqual(self.current(), ["【仓库地点】仓库在西岸"])
        self.add(4, "仓库改为南岸", at=2 * DAY + 500)
        self.add(4, "仓库改为南岸", at=5 * DAY)
        self.response = lambda _: {"items": [dict(title=title, content="仓库在南岸", refs=["1"], quotes=["改为南岸"])]}
        self.assertEqual(self.store.run_due(6 * DAY), 0)
        for space in (self.unit, "chat:global"):
            row, = self.store.request("chat", "list", dict(space=space, query="仓库"))["items"]
            self.assertEqual([s["messageId"] for s in row["sources"]], [3])
        self.assertEqual(self.current(), ["【仓库地点】仓库在西岸"])
        self.store.request("chat", "update", dict(action="forget", title=title, space=self.unit))
        self.put(7, "仓库在西岸", title, "仓库在西岸")
        self.assertEqual(self.current(), [])

    def test_missed_ref_repair_and_conflicting_ignores_are_atomic(self):
        self.add(1, "甲的预算是十元")
        self.add(2, "更正，甲的预算是二十元")
        partial = {"items": [dict(title="费用", content="十元", refs=["1"])]}
        self.response = lambda _: partial
        self.assertEqual(self.store.run_due(3 * DAY), 1)
        self.assertFalse(self.current())
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM pending").fetchone()[0], 2)
        self.response = lambda _: dict(partial, ignored=["1", "2"])
        self.assertEqual(self.store.run_due(3 * DAY), 1)
        self.response = lambda _: dict(items=[dict(title="费用", content="二十元", refs=["2"])], ignored=["1"])
        self.assertEqual(self.store.run_due(3 * DAY), 0)
        self.assertEqual(self.current(), ["【费用】二十元"])
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM pending").fetchone()[0], 0)
            self.assertEqual(sorted(r[0] for r in db.execute("SELECT disposition FROM receipts WHERE disposition IS NOT NULL")),
                             ["covered", "ignored"])

    def test_dense_input_is_one_topic_not_sixty_two_independent_titles(self):
        for i in range(1, 33):
            self.add(i, f"并发{2 * i}，队列Q{i}")
        def organize(changes):
            content = {int(c["ref"]) % 31: c["user"] for c in changes}
            return dict(items=[dict(title="节点配置", content="；".join(f"节点{i}：{v}" for i,v in content.items()),
                                   refs=[c["ref"] for c in changes], quotes=[c["user"] for c in changes])])
        self.response = organize
        self.assertEqual(self.store.run_due(33 * DAY), 0)
        with self.store._db() as db:
            row, = db.execute("SELECT content FROM topics WHERE space=?", (self.unit,))
            self.assertIn("节点1：并发64，队列Q32", row[0])
            self.assertNotIn("节点1：并发2，", row[0])
            self.assertEqual(row[0].count("节点"), 31)
            self.assertEqual(db.execute("SELECT count(*) FROM receipts WHERE disposition='covered'").fetchone()[0], 32)

    def test_topic_is_visible_after_calendar_changes_without_expiry_metadata(self):
        requests = []
        def capture(prompt, payload):
            requests.append((prompt, payload))
            return self.generate(prompt, payload)

        self.store.generate = capture
        self.put(1, "我常拍林鸟", "摄影", "常拍林鸟")
        self.put(2, "我也常拍水鸟", "摄影", "常拍林鸟和水鸟")
        self.assertEqual(len(requests), 4)
        self.assertEqual(requests[2][1]["previous"][0]["content"], "常拍林鸟")
        for prompt, payload in requests:
            self.assertNotIn("expiresOn", prompt)
            self.assertIn("currentDate", payload)
            for row in payload["changes"] + payload["previous"]:
                self.assertNotIn("expiresOn", row)
                self.assertIn("at", row)
        with self.store._db() as db:
            self.assertNotIn("expires_on", {r[1] for r in db.execute("PRAGMA table_info(topics)")})
        with patch("dreams.time.time", return_value=datetime(2026, 12, 28).timestamp()):
            self.assertIn("常拍林鸟和水鸟", str(self.current("摄影")))
            for space in (self.unit, "chat:global"):
                row, = self.store.request("chat", "list", dict(space=space, query="水鸟"))["items"]
                self.assertEqual(row["content"], "常拍林鸟和水鸟")

    def test_deprecated_expiry_output_is_not_accepted_as_a_permanent_plan(self):
        self.add(1, "周三计划去林城")
        self.response = lambda _: dict(items=[dict(title="出行", content="周三计划去林城", refs=["1"],
                                                  expiresOn="2026-06-03")])
        self.assertEqual(self.store.run_due(2 * DAY), 1)
        self.assertFalse(self.current("林城"))
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM pending").fetchone()[0], 1)
        self.response = lambda _: dict(items=[], ignored=["1"])
        self.assertEqual(self.store.run_due(2 * DAY), 0)
        self.assertFalse(self.current("林城"))

    def test_short_correction_masks_only_the_linked_record_in_context(self):
        self.put(1, "预算是5000元", "项目预算", "预算是5000元")
        self.add(2, "预算改为8000元，旧数作废。")
        self.assertFalse(self.current("按预算6500元如何"))
        self.assertFalse(self.current("5000"))
        row, = self.store.request("chat", "list", dict(space=self.unit, query="5000"))["items"]
        self.assertEqual(row["content"], "预算是5000元")  # masking is not deletion
        elsewhere = self.store.request("chat", "context", dict(scope="elsewhere", query="预算"))
        self.assertNotIn("5000", str(elsewhere))  # shared projection is stale too
        self.assertNotIn("8000", str(elsewhere))  # no early publication to a different scope
        self.store.request("chat", "update", dict(space="chat:unit:elsewhere", title="预算",
                                                  content="其他预算3000元", action="save"))
        self.assertIn("3000", str(self.store.request("chat", "context", dict(scope="elsewhere", query="预算"))))
        self.store.request("chat", "detach", {"threadId": "alpha"})
        self.assertIn("5000", str(self.current("预算")))
