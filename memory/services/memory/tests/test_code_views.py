"""Exercise Code through the actual scheduler, SQLite, context and management paths."""
from datetime import datetime
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from dreams import DreamStore


def ms(day):
    return int(datetime.fromisoformat(day).timestamp() * 1000)


class Projects(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "notebook"
        self.clock = self.enterContext(patch("dreams.time.time", return_value=ms("2026-04-03") / 1000))
        self.store = DreamStore(self.path, self.generate)
        self.topic = "工作台"
        self.events = []
        self.calls = []

    def generate(self, system, payload):
        self.calls.append(payload)
        return self.reply

    def ingest(self, text, event, day="2026-04-01", project="/private/one"):
        self.store.request("code", "ingest", dict(eventId=event, scope=project, threadId="job", at=ms(day),
                                                 user="请继续项目", assistant=text))

    def first(self):
        changes = {"项目简介": "工作台是摄影选片工具。", "近期目标": "接下来支持打印。",
                   "目录导航": "编辑器入口位于 src/private/board.ts。"}
        self.ingest("".join(changes.values()) + "已新增批量导出。", "one")
        self.reply = dict(items=[dict(title=k, content=v, refs=["1"], quotes=[v]) for k, v in changes.items()],
                          events=[dict(kind="feature", title="批量导出", aspect="GUI", ref="1", quote="已新增批量导出。")])
        self.assertEqual(self.store.run_due(ms("2026-04-02")), 0)
        self.assertEqual(len(self.calls), 1)  # no second Code global writer

    def view(self, role, query="", scope=None):
        if not scope:
            scope = "/private/one" if role == "code" else "unfiled"
        data = self.store.request(role, "context", dict(scope=scope, query=query))
        return "\n".join(r["text"] for r in data["dreams"])

    def manage(self):
        return self.store.request("chat", "list", dict(space="code:unit:/private/one", query=""))["items"]

    def test_current_project_and_external_audiences(self):
        self.first()
        self.store = DreamStore(self.path, self.generate)
        internal = self.view("code")
        self.assertIn("src/private/board.ts", internal)
        self.assertNotIn("批量导出", internal)
        self.assertFalse(self.view("code", scope="other"))
        self.assertNotIn("导出", self.view("code", "导出"))
        self.assertIn("board.ts", self.view("code", "入口"))
        for role in ("chat", "ambient"):
            public = self.view(role)
            for common in ("选片工具", "支持打印"):
                self.assertIn(common, public)
                self.assertIn(common, internal)
            self.assertIn("批量导出", public)
            self.assertNotIn("/private/", public)
            self.assertNotIn("目录导航", public)
            self.assertNotIn("board.ts", self.view(role, "board.ts"))
            self.assertIn("批量导出", self.view(role, "导出"))
        self.assertEqual({i["kind"] for i in self.manage()}, {"overview", "goals", "structure", "timeline"})

    def test_code_external_boundaries_hold_for_writes(self):
        self.first()
        for title in ("项目简介", "近期目标", "近期时间线", "新标题"):
            with self.assertRaises(ValueError):
                self.store.request("chat", "update", dict(space="code:unit:/private/one", action="save", title=title,
                                                        content="src/private/board.ts"))
        self.ingest("已修改 src/private/board.ts", "bad", "2026-04-02")
        self.reply = dict(items=[dict(title="近期目标", content="src/private/board.ts", refs=["1"])], events=[])
        self.assertEqual(self.store.run_due(ms("2026-04-03")), 1)
        self.assertNotIn("board.ts", self.view("chat"))
        self.assertIn("支持打印", self.view("chat"))

    def test_one_turn_may_support_several_spans_but_all_must_match(self):
        self.ingest("已完成试点。", "m")
        item = dict(title="近期目标", content="按计划继续项目，试点完成。", refs=["1"], quotes=["请继续项目", "伪造结果"])
        self.reply = dict(items=[item], events=[])
        self.assertEqual(self.store.run_due(ms("2026-04-02")), 1)
        self.assertFalse(self.manage())
        item["quotes"][1] = "已完成试点"
        self.assertEqual(self.store.run_due(ms("2026-04-02")), 0)
        self.assertIn("试点完成", self.view("code"))
        self.assertIn("试点完成", self.view("chat"))

    def test_feature_and_followup_across_days_existing_fix_is_coarse(self):
        self.first()
        self.ingest("已修复批量导出新引入的卡顿。已修复弹窗失焦。", "two", "2026-04-02")
        self.reply = dict(items=[], events=[dict(kind="regression", title="批量导出", aspect="性能",
                                                 ref="1", quote="已修复批量导出新引入的卡顿。"),
                                            dict(kind="fix", title="弹窗失焦", aspect="GUI", ref="1", quote="已修复弹窗失焦。")])
        self.assertEqual(self.store.run_due(ms("2026-04-03")), 0)
        text = self.view("ambient")
        self.assertEqual(text.count("批量导出"), 1)
        self.assertEqual(text.count("修复"), 1)
        self.assertNotIn("弹窗失焦", text)
        self.assertNotIn("卡顿", text)
        self.assertEqual(len(self.manage()), 4)

    def test_closed_month_is_evicted_on_read_and_silent_midnight(self):
        self.first()
        self.assertEqual(self.store.next_due_ms(), ms("2026-04-03"))
        self.reply = dict(items=[], events=[], weeklySummaries={"2026-03-30": "改进工作台批量导出。"})
        self.clock.return_value = ms("2026-04-09") / 1000
        self.assertEqual(self.store.run_due(ms("2026-04-09")), 0)
        self.assertIn("2026-03-30 至 2026-04-05", self.view("chat"))
        self.assertEqual(self.calls[-1]["previous"], [])
        self.assertEqual(self.calls[-1]["changes"], [])
        self.assertNotIn("src/private", str(self.calls[-1]))
        self.assertEqual(self.store.run_due(ms("2026-04-10")), 0)
        self.clock.return_value = ms("2026-05-05") / 1000
        self.assertIn("批量导出", self.view("ambient"))
        self.clock.return_value = ms("2026-05-06") / 1000
        self.assertNotIn("批量导出", self.view("chat"))
        self.assertNotIn("导出", self.view("ambient", "导出"))
        self.assertEqual(len(self.manage()), 3)
        self.assertEqual(self.store.run_due(ms("2026-05-06")), 0)
        self.assertIsNone(self.store.next_due_ms())
        with self.store._db() as db:
            self.assertFalse(db.execute("SELECT 1 FROM topics WHERE timeline IS NOT NULL").fetchone())
        self.assertEqual(len(self.calls), 2)


    def test_completed_repairs_do_not_outlive_timeline_in_goals(self):
        self.first()
        self.ingest("已修复意外退出。", "fix", "2026-04-02")
        self.reply = dict(events=[dict(kind="fix", title="意外退出", ref="1", aspect="运行时错误处理", quote="已修复意外退出。")],
                          items=[dict(title="近期目标", refs=["1"], content="已修复意外退出。")])
        self.assertEqual(self.store.run_due(ms("2026-04-03")), 1)
        self.assertNotIn("意外退出", self.view("chat"))
        self.reply["items"] = []
        self.assertEqual(self.store.run_due(ms("2026-04-03")), 0)
        self.assertIn("运行时错误处理", self.view("chat"))
        self.assertNotIn("意外退出", self.view("code"))
        self.assertIn("接下来支持打印", self.view("code"))

    def test_ambiguous_or_unverified_events_cannot_consume_batch(self):
        self.ingest("计划新增批量导出。", "plan")
        self.reply = dict(items=[], events=[dict(kind="feature", title="批量导出", aspect="GUI", ref="1",
                                                quote="新增批量导出")])
        self.assertEqual(self.store.run_due(ms("2026-04-02")), 1)
        self.assertFalse(self.view("chat"))
        self.reply = dict(items=[], events=[], ignored=["1"])
        self.assertEqual(self.store.run_due(ms("2026-04-02")), 0)
        self.assertEqual(len(self.calls), 3)

    def test_owner_controls_do_not_require_rebuilding_projection(self):
        self.first()
        for action, present in (("mute", False), ("unmute", True), ("forget", False)):
            self.store.request("chat", "update", dict(space="code:unit:/private/one", action=action, title="近期时间线"))
            self.assertEqual("批量导出" in self.view("chat"), present)
            self.assertEqual("批量导出" in self.view("ambient"), present)
            self.assertIn("board.ts", self.view("code"))
