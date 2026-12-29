"""Trace current evidence across additions, corrections, projections and retirement."""
import tempfile
import unittest
from pathlib import Path

from dreams import DAY, DreamStore


class Lineage(unittest.TestCase):
    def setUp(self):
        self.db = Path(self.enterContext(tempfile.TemporaryDirectory())) / "state.sqlite"
        self.unit = "chat:unit:unfiled"
        self.project = True
        self.store = DreamStore(self.db, self.generate)
        self.n = 0

    def generate(self, system, payload):
        if payload["space"] == self.unit:
            return {"items": self.items}
        return {"select": [c["ref"] for c in payload["changes"]] if self.project else []}

    def turn(self, text, key="南馆展台", **extra):
        self.n += 1
        self.store.request("chat", "ingest", dict(eventId=str(self.n), threadId=f"t{self.n}",
            branchId="main", messageId=self.n, at=self.n*DAY+1, user=text, assistant="", scope="unfiled"))
        self.items = [dict(key=key, text=text, refs=["1"], quotes=[text], kind="state", topic="工作", **extra)]

    def close(self, expected=0):
        self.assertEqual(self.store.run_due((self.n+1)*DAY), expected)

    def check_current(self, text, messages):
        for space in (self.unit, "chat:global"):
            row, = self.store.request("chat", "list", dict(space=space,page=1,query="南馆展台"))["items"]
            self.assertEqual(row["title"], text)
            self.assertEqual([s["messageId"] for s in row["sources"]], messages)
            self.assertNotIn("quotes", row)

    def test_additions_survive_reopen_then_correct_and_forget_without_re_election(self):
        self.turn("南馆展台限高三米。")
        self.close()
        self.project = False
        self.turn("布展必须从东门进场。", append=True)
        self.close()
        self.store = DreamStore(self.db, self.generate)
        self.check_current("南馆展台限高三米。 布展必须从东门进场。", [2, 1])
        self.turn("南馆展台限高两米，改从西门进场。")
        self.close()
        self.check_current("南馆展台限高两米，改从西门进场。", [3])
        for query in ("三米", "东门"):
            self.assertFalse(self.store.request("chat", "search", dict(scope="unfiled", query=query))["items"])
        result = self.store.request("chat", "update", dict(space="chat:global", key="南馆展台", action="forget"))
        self.assertEqual([s["messageId"] for s in result["sources"]], [3])
        self.store = DreamStore(self.db, self.generate)
        self.turn("南馆展台限高三米。")
        self.close()
        with self.store._db() as db:
            for table in ("facts", "sources", "edges", "changes"):
                self.assertFalse(db.execute("SELECT 1 FROM " + table).fetchall())

    def test_mixed_revision_is_not_a_full_addition_even_with_long_overlap(self):
        common = "南馆展台三代可折叠转运箱的运输申请和外箱尺寸表要交至服务中心"
        self.turn(common + "甲窗口")
        self.close()
        self.turn("更正：" + common + "乙窗口", append=True)
        self.close(1)
        self.assertEqual(self.store.request("chat", "search", dict(scope="unfiled", query="甲窗口"))["items"], [])
        self.items[0].pop("append")
        self.items[0]["text"] = common + "乙窗口"
        self.close()
        self.check_current(common + "乙窗口", [2])

    def test_unknown_invalid_or_cross_key_addition_is_atomic(self):
        self.turn("南馆展台一代须预约。")
        self.close()
        self.turn("北馆展台二代须登记。", "北馆展台", append=True)
        self.close(1)
        self.items[0].update(key="南馆展台", replaces=["另一馆"])
        self.close(1)
        self.items[0].update(replaces=[], append="yes")
        self.close(1)
        self.items[0].update(key="北馆展台", append=False)
        self.close()
        self.check_current("南馆展台一代须预约。", [1])
        row, = self.store.request("chat", "search", dict(scope="unfiled", query="二代"))["items"]
        self.assertEqual([s["messageId"] for s in row["sources"]], [2])

    def test_old_value_in_retirement_clause_requires_a_clean_revision(self):
        self.turn("南馆展台使用青竹入口。")
        self.close()
        self.turn("改走枫叶通道，青竹入口已停用。")
        original = self.generate
        calls = []
        def repair(system, payload):
            if payload["space"] == self.unit:
                calls.append(system)
                if len(calls) == 2:
                    return {"items": [dict(self.items[0], text="南馆展台使用枫叶通道。")]}
            return original(system, payload)
        self.store.generate = repair
        self.close()
        self.assertEqual(len(calls), 2)
        self.assertIn("不附旧值", calls[1])
        self.check_current("南馆展台使用枫叶通道。", [2])
        self.assertFalse(self.store.request("chat", "search", dict(scope="unfiled", query="青竹"))["items"])

    def test_failed_repair_cannot_omit_the_correction_or_consume_the_batch(self):
        self.turn("南馆展台使用双层玻璃。")
        self.close()
        self.turn("采用树脂，双层玻璃已废止。")
        replies = iter([{"items": self.items}, {"items": []}])
        self.store.generate = lambda *_: next(replies)
        self.close(1)
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM pending").fetchone()[0], 1)
        self.check_current("南馆展台使用双层玻璃。", [1])

    def test_management_edit_keeps_routing_only(self):
        self.turn("南馆展台为红色")
        self.close()
        self.store.request("chat", "update", dict(space="chat:global",key="南馆展台",action="save",text="蓝色"))
        self.check_current("蓝色", [])
        self.store.request("chat", "move", dict(threadId="t1",scope="other"))
        moved, = self.store.request("chat", "list", dict(space="chat:unit:other",page=1,query="蓝色"))["items"]
        self.assertEqual(moved["sources"], [])
