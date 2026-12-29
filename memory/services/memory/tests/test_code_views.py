"""Exercise Code through the actual scheduler, SQLite, context and management paths."""
from datetime import datetime
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from dreams import DreamStore, ProjectConflict


def ms(day):
    return int(datetime.fromisoformat(day).timestamp() * 1000)


class Projects(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "notebook"
        self.clock = self.enterContext(patch("dreams.time.time", return_value=ms("2026-04-03") / 1000))
        self.store = DreamStore(self.path, self.generate)
        self.calls = []

    def generate(self, system, payload):
        self.calls.append(payload)
        return self.reply

    def ingest(self, text, event, day="2026-04-01", project="/private/one"):
        self.store.request("code", "ingest", dict(eventId=event, scope=project, threadId="job", at=ms(day),
                                                 user="请继续项目", assistant=text))

    def first(self):
        identity = dict(scope="/private/one", device="a" * 36)
        task = self.store.request("code", "project-claim", identity)["task"]
        self.assertTrue(task)
        self.store.request("code", "project-complete", dict(**identity, task=task,
                           overview="工作台是摄影选片工具。", navigation="编辑器入口位于 src/private/board.ts。"))
        self.ingest("已新增批量导出，下一步支持打印。", "one")
        self.reply = dict(items={"近期目标": "接下来支持打印。"}, events=[["00:00", "feature", "GUI", "批量导出"]])
        self.assertEqual(self.store.run_due(ms("2026-04-02")), 0)
        self.assertEqual(len(self.calls), 1)  # no second Code global writer
        self.assertEqual(self.calls[0]["previous"], {})
        self.assertNotIn("board.ts", str(self.calls))

    def view(self, role, query="", scope=None):
        if not scope:
            scope = "/private/one" if role == "code" else "unfiled"
        data = self.store.request(role, "context", dict(scope=scope, query=query))
        return "\n".join(r["text"] for r in data["dreams"])

    def manage(self):
        return self.store.request("chat", "list", dict(space="code:unit:/private/one", query=""))["items"]

    def test_abandoned_task_can_be_reassigned_and_only_new_daily_activity_refreshes(self):
        a = dict(scope="/private/one", device="a" * 36)
        b = a | {"device": "b" * 36}
        def claim(identity):
            return self.store.request("code", "project-claim", identity)["task"]
        def publish(identity, task):
            return self.store.request("code", "project-complete", identity | dict(
                task=task, overview="排版工具", navigation="入口 src/layout.py"))
        first = claim(a)
        self.clock.return_value += 599
        self.assertIsNone(claim(b))
        self.clock.return_value += 1
        replacement = claim(b)
        self.assertTrue(replacement)
        self.assertNotEqual(first, replacement)
        with self.assertRaises(ProjectConflict):
            publish(a, first)
        publish(b, replacement)
        self.assertEqual(self.store.run_due(ms("2026-04-02")), 0)
        self.assertIsNone(claim(a))
        self.ingest("优化排版", "work")
        for name in ("项目简介", "目录导航"):
            self.reply = dict(items={name: "篡改"}, events=[])
            self.assertEqual(self.store.run_due(ms("2026-04-03")), 1)
            self.assertIsNone(claim(a))
        self.reply = dict(items={"近期目标": "优化排版"}, events=[])
        self.assertEqual(self.store.run_due(ms("2026-04-03")), 0)
        self.assertIn("排版工具", self.view("code"))
        self.assertTrue(claim(a))
        self.assertIsNone(claim(b))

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
        items = self.manage()
        self.assertEqual({i["title"] for i in items}, {"项目简介", "近期目标", "目录导航", "近期时间线"})
        for item in items:
            self.assertEqual(set(item), {"id", "title", "content", "updatedAt"})

    def test_reported_work_in_progress_can_revise_goals_but_not_the_timeline(self):
        self.first()
        progress = "正在联调打印，尚未完成。"
        self.ingest(progress, "progress", "2026-04-02")
        self.reply = dict(items={"近期目标": progress}, events=[])
        self.assertEqual(self.store.run_due(ms("2026-04-03")), 0)
        self.assertEqual(self.calls[-1]["previous"], {"近期目标": "接下来支持打印。"})
        self.assertIn(progress, self.view("code"))
        self.assertIn(progress, self.view("chat"))
        timeline, = [item for item in self.manage() if item["title"] == "近期时间线"]
        self.assertNotIn("打印", timeline["content"])
        self.assertIn("批量导出", timeline["content"])

    def test_code_external_boundaries_hold_for_writes(self):
        self.first()
        for title in ("项目简介", "近期目标", "近期时间线", "新标题"):
            with self.assertRaises(ValueError):
                self.store.request("chat", "update", dict(space="code:unit:/private/one", action="save", title=title,
                                                        content="src/private/board.ts"))
        self.ingest("已修改 src/private/board.ts", "bad", "2026-04-02")
        self.reply = dict(items={"近期目标": "src/private/board.ts"}, events=[])
        self.assertEqual(self.store.run_due(ms("2026-04-03")), 1)
        self.assertNotIn("board.ts", self.view("chat"))
        self.assertIn("支持打印", self.view("chat"))

    def test_model_classification_needs_no_literal_match_or_completion_verb(self):
        self.ingest("打印试点结束，入口现可使用。", "pilot")
        self.reply = dict(items={"近期目标": "打印试点完成，接下来完善用户引导。"},
                          events=[["00:00", "feature", "GUI", "打印预览（试点）"]])
        self.assertEqual(self.store.run_due(ms("2026-04-02")), 0)
        self.assertIn("打印试点完成", self.view("code"))
        self.assertIn("打印预览（试点）", self.view("chat"))
        self.assertEqual(set(self.calls[0]), {"date", "previous", "conversations"})
        self.assertEqual(self.calls[0]["previous"], {})

    def test_feature_and_followup_across_days_existing_fix_is_coarse(self):
        self.first()
        self.ingest("已修复批量导出新引入的卡顿。已修复弹窗失焦。", "two", "2026-04-02")
        self.reply = dict(items={}, events=[["00:00", "regression", "性能", "批量导出"],
                                            ["00:00", "fix", "GUI", "弹窗失焦"]])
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
        self.reply = dict(items={}, events=[], weeklySummaries={"2026-03-30": "改进工作台批量导出。"})
        self.clock.return_value = ms("2026-04-09") / 1000
        self.assertEqual(self.store.run_due(ms("2026-04-09")), 0)
        self.assertIn("2026-03-30 至 2026-04-05", self.view("chat"))
        self.assertEqual(self.calls[-1]["previous"], {})
        self.assertEqual(self.calls[-1]["conversations"], [])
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

    def test_event_format_and_safety_failures_roll_back_items(self):
        self.ingest("已修复意外退出。", "fix")
        self.reply = dict(items={"近期目标": "继续稳定性测试。"})
        for bad in (None, [["00:00", "fix", "GUI"]], [["00:00", "feature", "GUI", "src/private/board.ts"]],
                    [["00:00", "fix", "GUI", "密码:example"]]):
            if bad is not None:
                self.reply["events"] = bad
            with self.subTest(bad=bad):
                self.assertEqual(self.store.run_due(ms("2026-04-02")), 1)
                self.assertFalse(self.manage())
        self.reply["events"] = [["00:00", "fix", "运行时错误处理", "意外退出"]]
        self.assertEqual(self.store.run_due(ms("2026-04-02")), 0)
        self.assertIn("运行时错误处理", self.view("chat"))
        self.assertNotIn("意外退出", self.view("chat"))
        self.assertIn("继续稳定性测试", self.view("code"))

    def test_forget_timeline_withdraws_it_without_rebuilding_projection(self):
        self.first()
        result = self.store.request("chat", "update", dict(space="code:unit:/private/one", action="forget",
                                                          title="近期时间线"))
        self.assertEqual(result, {"ok": True})
        self.assertNotIn("批量导出", self.view("chat"))
        self.assertNotIn("批量导出", self.view("ambient"))
        self.assertIn("board.ts", self.view("code"))
        self.assertEqual(len(self.calls), 1)
