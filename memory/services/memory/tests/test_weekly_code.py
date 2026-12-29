"""Calendar-week acceptance through DreamStore, with synthetic Code turns only."""
from datetime import datetime
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from dreams import DreamStore


PROJECT = "/private/studio"
NAVIGATION = "选片入口位于 src/private/album.py。"
START = "2025-12-29"
SUNDAY = "2026-01-04"
MONDAY = "2026-01-05"
SUMMARY = "完善了选片工具的筛选和归档能力。"


def ms(local):
    return int(datetime.fromisoformat(local).timestamp() * 1000)


def turns(payload):
    return [row for group in payload["conversations"] for rows in group.values() for row in rows]


class WeeklyCode(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "topics"
        self.clock = self.enterContext(patch("dreams.time.time", return_value=ms(START) / 1000))
        self.store = DreamStore(self.path, self.generate)
        self.summaries = {START: SUMMARY}
        self.serial = 0

    def ingest(self, local, title, *, navigation=False):
        self.serial += 1
        answer = f"已新增{title}。" if title else "收到。"
        self.store.request("code", "ingest", dict(eventId=str(self.serial), threadId="editing", scope=PROJECT,
                                                 at=ms(local), user="继续选片项目",
                                                 assistant=answer + (NAVIGATION if navigation else "")))

    def generate(self, system, payload):
        self.calls.append(payload)
        result = dict(items={}, events=[])
        for stamp, _, answer in turns(payload):
            sentence, _, navigation = answer.partition("。")
            if navigation:
                result["items"]["目录导航"] = navigation
            if sentence.startswith("已新增"):
                result["events"].append([stamp, "feature", "GUI", sentence.removeprefix("已新增")])
        if "weeksToSummarize" in payload:
            result["weeklySummaries"] = self.summaries
        return result

    def settle(self, day, failures=0):
        self.calls = []
        self.clock.return_value = ms(day) / 1000
        self.assertEqual(self.store.run_due(ms(day)), failures)
        return self.calls

    def view(self, role, query=""):
        scope = PROJECT if role == "code" else "unfiled"
        data = self.store.request(role, "context", dict(scope=scope, query=query))
        if role != "code":
            self.assertNotIn(PROJECT, str(data))
            self.assertNotIn("album.py", str(data))
        return "\n".join(row["text"] for row in data["dreams"])

    def test_year_boundary_and_three_closed_days_overlap(self):
        self.ingest(START, "相册导入", navigation=True)
        self.ingest("2026-01-01", "时间筛选")
        self.ingest("2026-01-02", "颜色筛选")
        self.ingest("2026-01-03", "星级筛选")
        daily, = self.settle(SUNDAY)
        self.assertNotIn("weeksToSummarize", daily)
        self.assertIn("相册导入", self.view("chat"))

        self.ingest(SUNDAY + " 23:59:59", "批量归档")
        self.ingest(MONDAY, "图库预览")
        closing, = self.settle(MONDAY)
        sunday, = turns(closing)
        week, = closing["weeksToSummarize"]
        self.assertEqual((week["start"], week["end"]), (START, SUNDAY))
        self.assertEqual(set(week), {"start", "end", "days", "recentDates"})
        self.assertEqual(closing["date"], SUNDAY)
        self.assertEqual(sunday, ["23:59", "继续选片项目", "已新增批量归档。"])
        self.assertIn("相册导入", week["days"][START])
        self.assertNotIn("相册导入", closing["recent"])
        self.assertNotIn("图库预览", str(closing))
        for role in ("chat", "ambient"):
            text = self.view(role)
            self.assertEqual(text.count(SUMMARY), 1)
            for title in ("颜色筛选", "星级筛选", "批量归档"):
                self.assertIn(title, text)
            for title in ("相册导入", "时间筛选", "图库预览"):
                self.assertNotIn(title, text)
            self.assertIn(SUMMARY, self.view(role, "归档能力"))
        self.assertIn(NAVIGATION, self.view("code"))
        self.assertNotIn("近期时间线", self.view("code"))
        self.assertNotIn("归档", self.view("code", "归档"))

        tuesday, = self.settle("2026-01-06")
        self.assertNotIn("weeksToSummarize", tuesday)
        self.assertNotIn(SUMMARY, str(tuesday))
        self.assertIn("批量归档", tuesday["recent"])
        for role in ("chat", "ambient"):
            text = self.view(role)
            self.assertNotIn("颜色筛选", text)
            for title in ("星级筛选", "批量归档", "图库预览", SUMMARY):
                self.assertIn(title, text)
        self.assertFalse(self.settle("2026-01-11"))
        self.assertIn("图库预览", self.view("chat"))
        self.assertNotIn("批量归档", self.view("chat"))

    def test_silent_week_close_survives_failure_restart_and_expires_by_sunday(self):
        self.ingest(START, "归档筛选", navigation=True)
        self.settle(SUNDAY)
        self.assertEqual(self.store.next_due_ms(), ms(MONDAY))
        self.summaries = {}
        failed = self.settle(MONDAY, failures=1)
        self.assertTrue(failed)
        self.assertIn("归档筛选", self.view("chat"))
        self.store = DreamStore(self.path, self.generate)
        self.assertEqual(self.store.next_due_ms(), ms(MONDAY))
        self.summaries = {START: SUMMARY}
        retry, = self.settle(MONDAY)
        self.assertEqual(retry["conversations"], [])
        self.assertEqual(retry["previous"], {})
        self.assertNotIn("date", retry)
        self.assertNotIn("album.py", str(retry))
        self.assertEqual(retry["weeksToSummarize"], failed[0]["weeksToSummarize"])
        self.assertIn(SUMMARY, self.view("ambient"))
        self.assertFalse(self.settle(MONDAY))

        self.clock.return_value = ms("2026-02-04") / 1000
        self.assertIn(SUMMARY, self.view("chat"))
        self.clock.return_value = ms("2026-02-05") / 1000
        self.assertFalse(self.view("chat"))
        self.assertFalse(self.view("ambient", "归档能力"))
        self.assertFalse(self.settle("2026-02-05"))
        self.assertIsNone(self.store.next_due_ms())
        self.assertIn(NAVIGATION, self.view("code"))

    def test_only_last_batch_seals_and_wrong_week_rolls_back_that_batch(self):
        self.ingest(SUNDAY, "人像筛选")
        self.ingest(SUNDAY, "标签归档", navigation=True)
        self.summaries = {MONDAY: SUMMARY}  # Valid Monday, but for a different week.
        # Fit exactly one turn, regardless of the prompt and tokenizer versions.
        with patch("dreams.input_tokens", side_effect=lambda system, body: body.count("继续选片项目") * 1000):
            self.store.window = lambda: 1500
            first, *failed = self.settle(MONDAY, failures=1)
        self.assertEqual(len(turns(first)), 1)
        self.assertNotIn("weeksToSummarize", first)
        self.assertTrue(failed)
        for last in failed:
            week, = last["weeksToSummarize"]
            self.assertIn("人像筛选", week["days"][SUNDAY])
            self.assertEqual(len(turns(last)), 1)
        self.assertIn("人像筛选", self.view("chat"))
        self.assertNotIn("标签归档", self.view("chat"))
        self.assertFalse(self.view("code"))

        self.store = DreamStore(self.path, self.generate)
        self.ingest(SUNDAY + " 21:00", "按月归档")
        self.summaries = {START: SUMMARY}
        retry, = self.settle(MONDAY)
        self.assertEqual([r[2] for r in turns(retry)], ["已新增标签归档。" + NAVIGATION, "已新增按月归档。"])
        self.assertEqual(retry["weeksToSummarize"][0]["start"], START)
        self.assertIn(NAVIGATION, self.view("code"))
        self.assertIn(SUMMARY, self.view("chat"))
        self.assertIn("按月归档", self.view("chat"))
        self.assertFalse(self.settle(MONDAY))

    def test_late_turn_does_not_reopen_a_sealed_week(self):
        self.ingest(START, "色调筛选")
        self.settle(MONDAY)
        self.store = DreamStore(self.path, self.generate)
        self.ingest("2025-12-31", "补录标签", navigation=True)
        self.ingest(MONDAY, "打印预览")
        late, = self.settle("2026-01-06")
        self.assertNotIn("weeksToSummarize", late)
        self.assertNotIn(SUMMARY, str(late))
        self.assertIn(NAVIGATION, self.view("code"))
        self.assertNotIn("补录标签", self.view("chat"))
        self.assertIn(SUMMARY, self.view("chat"))
        self.summaries = {MONDAY: "支持打印前检查照片。"}
        next_close, = self.settle("2026-01-12")
        week, = next_close["weeksToSummarize"]
        self.assertEqual(week["start"], MONDAY)
        self.assertIn("打印预览", week["days"][MONDAY])
        self.assertNotIn("补录标签", str(next_close))
        self.assertNotIn(SUMMARY, str(next_close))
        self.assertEqual(self.view("ambient").count(SUMMARY), 1)

    def test_catch_up_separates_weeks_and_rejects_private_prose_atomically(self):
        self.ingest(START, "日期筛选")
        self.ingest(SUNDAY, "相册归档")
        self.ingest(MONDAY, "打印预览", navigation=True)
        self.ingest("2026-01-12", "图像标注")
        self.summaries = {START: SUMMARY, MONDAY: NAVIGATION}
        self.settle("2026-01-13", failures=1)
        for role in ("chat", "ambient", "code"):
            self.assertFalse(self.view(role))

        printing = "支持打印前检查照片。"
        self.summaries = {START: SUMMARY, MONDAY: printing}
        catch_up, = self.settle("2026-01-13")
        weeks = catch_up["weeksToSummarize"]
        self.assertEqual([(w["start"], w["end"]) for w in weeks], [(START, SUNDAY), (MONDAY, "2026-01-11")])
        self.assertNotIn("date", catch_up)
        self.assertEqual([r[0] for r in turns(catch_up)],
                         [f"{day} 00:00" for day in (START, SUNDAY, MONDAY, "2026-01-12")])
        text = self.view("chat")
        for title in (SUMMARY, printing, "图像标注"):
            self.assertEqual(text.count(title), 1)
        self.assertIn(NAVIGATION, self.view("code"))
        self.assertNotIn(printing, self.view("code"))

    def test_week_without_events_cannot_create_a_summary(self):
        self.ingest(SUNDAY, "")
        self.settle(MONDAY, failures=1)
        self.assertFalse(self.view("chat"))
        self.summaries = {}
        retry, = self.settle(MONDAY)
        self.assertEqual(len(turns(retry)), 1)
        self.assertIsNone(self.store.next_due_ms())
        self.assertFalse(self.view("ambient"))
