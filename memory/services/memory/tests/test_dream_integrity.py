"""Regressions for time, claim provenance and atomic coverage of daily Dream events."""
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from dreams import DAY, DreamStore, _previous


class Integrity(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "memory.sqlite"
        self.unit = "chat:unit:studio"
        self.store = DreamStore(self.path, self.generate)
        self.calls = []

    def generate(self, prompt, payload):
        changes = payload["changes"]
        if payload["space"] != self.unit:
            return {"select": [c["ref"] for c in changes]}
        self.calls.append(changes)
        return self.response(changes)

    def add(self, i, user, at=None, assistant=""):
        self.store.request("chat", "ingest", dict(scope="studio", threadId="alpha", branchId="original",
            eventId=str(i), messageId=i, at=i * DAY + 100 if at is None else at, user=user, assistant=assistant))

    def current(self, query=""):
        return [d["text"] for d in self.store.request("chat", "context", dict(scope="studio", query=query))["dreams"]]

    def put(self, i, user, key, value, **options):
        self.add(i, user)
        self.response = lambda _: {"items": [dict(key=key, text=value, quotes=[user], refs=["1"], **options)]}
        self.assertEqual(self.store.run_due((i + 1) * DAY), 0)

    def test_return_replaces_sources_but_replay_and_forget_remain_blocked(self):
        key = "仓库地点"
        self.put(1, "仓库在西岸", key, "仓库在西岸")
        self.put(2, "仓库迁往南岸", key, "仓库在南岸")
        self.put(3, "仓库已迁回西岸", key, "仓库在西岸")
        self.store = DreamStore(self.path, self.generate)
        self.assertEqual(self.current(), ["仓库在西岸"] * 2)
        self.add(4, "仓库改为南岸", at=2 * DAY + 500)
        self.add(4, "仓库改为南岸", at=5 * DAY)
        self.response = lambda _: {"items": [dict(key=key, text="仓库在南岸", refs=["1"], quotes=["改为南岸"])]}
        self.assertEqual(self.store.run_due(6 * DAY), 0)
        rows = self.store.request("chat", "search", dict(scope="studio", query="仓库"))["items"]
        self.assertEqual([[s["messageId"] for s in r["sources"]] for r in rows], [[3], [3]])
        self.assertEqual(self.current(), ["仓库在西岸"] * 2)
        self.store.request("chat", "update", dict(action="forget", key=key, space=self.unit))
        self.put(7, "仓库在西岸", key, "仓库在西岸")
        self.assertEqual(self.current(), [])

    def test_ignored_return_requires_one_revised_subject_and_same_branch(self):
        self.put(1, "仓库在东岸", "仓库地点", "仓库在东岸")
        self.put(2, "仓库迁往南岸", "仓库地点", "仓库在南岸")
        calls = []
        def generate(prompt, payload):
            if payload["space"] != self.unit:
                return {"select": ["1"]}
            calls.append(payload)
            if "sameThread" not in payload:
                return {"items": [], "ignored": ["1"]}
            self.assertEqual(payload["sameThread"], [{"ref":"1", "previousKey":"仓库地点"}])
            return {"items": [dict(key="仓库地点", text="仓库在东岸", refs=["1"], quotes=["迁回东岸"])]}
        self.store.generate = generate
        self.store.request("chat", "ingest", dict(scope="studio", threadId="alpha", branchId="unrelated",
            eventId="other", messageId=3, at=3 * DAY, user="今天迁回东岸", assistant=""))
        self.assertEqual(self.store.run_due(4 * DAY), 0)
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.current(), ["仓库在南岸"] * 2)
        self.add(5, "今天迁回东岸")
        self.assertEqual(self.store.run_due(6 * DAY), 0)
        self.assertEqual(len(calls), 3)
        self.assertEqual(self.current(), ["仓库在东岸"] * 2)

    def test_unsupported_decision_does_not_consume_an_event(self):
        user = "我没有决定选甲。只问迁移成本。"
        self.add(1, user, assistant="建议你选乙。")
        for quote in ("决定选甲", "建议你选乙", "只问迁移成本"):
            self.response = lambda _: {"items": [dict(key="选择", kind="decision", text="已确定方案",
                                                       refs=["1"], quotes=[quote])]}
            self.assertEqual(self.store.run_due(2 * DAY), 1)
            self.assertFalse(self.current())
        self.response = lambda _: {"items": [], "ignored": ["1"]}
        self.assertEqual(self.store.run_due(2 * DAY), 0)
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM receipts WHERE disposition='ignored'").fetchone()[0], 1)

    def test_missed_ref_repair_and_conflicting_ignores_are_atomic(self):
        self.add(1, "甲的预算是十元")
        self.add(2, "更正，甲的预算是二十元")
        partial = {"items": [dict(key="费用", text="十元", refs=["1"])]}
        self.response = lambda _: partial
        self.assertEqual(self.store.run_due(3 * DAY), 1)
        self.assertFalse(self.current())
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM pending").fetchone()[0], 2)
        self.response = lambda _: dict(partial, ignored=["1", "2"])
        self.assertEqual(self.store.run_due(3 * DAY), 1)
        self.response = lambda _: dict(items=[dict(key="费用", text="二十元", refs=["2"])], ignored=["1"])
        self.assertEqual(self.store.run_due(3 * DAY), 0)
        self.assertEqual(self.current(), ["二十元"] * 2)
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM pending").fetchone()[0], 0)
            self.assertEqual(sorted(r[0] for r in db.execute("SELECT disposition FROM receipts WHERE disposition IS NOT NULL")),
                             ["covered", "ignored"])

    def test_dense_input_splits_and_keeps_final_correction(self):
        for i in range(1, 33):
            self.add(i, f"并发{2 * i}，队列Q{i}")
        def organize(changes):
            items = []
            for c in changes:
                v, q = c["user"].split("，")
                i = int(q.removeprefix("队列Q"))
                node = 1 if i == 32 else i
                items.extend([dict(key=f"并发{node}", text=v, refs=[c["ref"]]),
                              dict(key=f"队列{node}", text=q, refs=[c["ref"]])])
            return dict(items=items)
        self.response = organize
        self.assertEqual(self.store.run_due(33 * DAY), 0)
        self.assertEqual([len(c) for c in self.calls], [16, 16])
        with self.store._db() as db:
            rows = dict(db.execute("SELECT key, text FROM facts WHERE space=?", (self.unit,)))
            self.assertEqual((len(rows), rows["并发1"], rows["队列1"]), (62, "并发64", "队列Q32"))
            self.assertEqual(db.execute("SELECT count(*) FROM receipts WHERE disposition='covered'").fetchone()[0], 32)

    def test_expired_plan_is_not_a_current_fact_or_a_completed_visit(self):
        self.put(1, "周三计划去林城", "出行", "周三计划去林城", expiresOn="2026-06-03", topic="行程")
        def on(day):
            return patch("dreams.time.time", return_value=datetime(2026, 6, day, 13).timestamp())
        with on(3):
            self.assertEqual(len(self.current("林城")), 2)
        with on(5):
            self.assertFalse(self.current("林城"))
            self.assertFalse(self.current())
            self.assertIn("未证实执行", str(self.current("之前林城的计划")))
            self.assertIn("已到期", str(self.store.request("chat", "search", dict(scope="studio", query="林城"))))

    def test_short_correction_masks_only_the_linked_record_and_search(self):
        self.put(1, "预算是5000元", "项目预算", "预算是5000元")
        self.add(2, "预算改为8000元，旧数作废。")
        self.assertFalse(self.current("按预算6500元如何"))
        self.assertFalse(self.store.request("chat", "search", dict(scope="studio", query="5000"))["items"])
        elsewhere = self.store.request("chat", "context", dict(scope="elsewhere", query="预算"))
        self.assertNotIn("5000", str(elsewhere))  # shared projection is stale too
        self.assertNotIn("8000", str(elsewhere))  # no early publication to a different scope
        self.store.request("chat", "update", dict(space="chat:unit:elsewhere", key="预算",
                                                  text="其他预算3000元", action="save"))
        self.assertIn("3000", str(self.store.request("chat", "context", dict(scope="elsewhere", query="预算"))))
        self.store.request("chat", "detach", {"threadId": "alpha"})
        self.assertIn("5000", str(self.current("预算")))

    def test_mutation_target_is_not_displaced_by_background(self):
        rows = [dict(id=i, topic="配置", key=f"域名{i}", at=i, manual=False, kind="state", text="示例" * 100)
                for i in range(80)]
        rows[-1]["key"] = "轮班方式"
        changes = [dict(user="轮班方式改成隔周", assistant="配置" * 200, at=100)]
        self.assertEqual(_previous(rows, changes, compact=True)[0]["key"], "轮班方式")
