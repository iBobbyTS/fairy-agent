"""Timeline tests use synthetic model events and server-local dates."""
from datetime import date, timedelta
import json
import unittest

from dream_timeline import context, merge, render


DAY = date(2026, 12, 28)


def record(title="批量导出", kind="feature", aspect="GUI", day=DAY, minute=0):
    return [f"{day} 09:{minute:02d}", kind, aspect, title]


def add(*records, previous="", today=DAY):
    return merge(previous, list(records), None, today)


class Timeline(unittest.TestCase):
    def test_empty_and_replayed_batches_do_not_create_extra_rows(self):
        self.assertEqual(add(), "")
        self.assertEqual(render("", DAY), "")
        state = add(record(), record())
        self.assertEqual(add(record(), previous=state), state)
        self.assertEqual(render(state, DAY), "2026-12-28 · GUI：新增批量导出")

    def test_fold_by_explicit_feature_and_elapsed_minutes_not_day_or_aspect(self):
        start = DAY - timedelta(days=3)
        feature = record(day=start)
        repair = record(kind="regression", aspect="性能")
        state = add(feature, today=start)
        folded = add(repair, previous=state)
        self.assertEqual(folded, state)
        self.assertEqual(add(repair, feature), state)
        self.assertNotIn("批量导出", add(repair))
        for other in (record(kind="regression", minute=1),
                      record("单项导出", kind="regression"),
                      record(kind="fix"),
                      record(kind="regression", day=start - timedelta(days=1))):
            with self.subTest(other=other):
                self.assertIn("修复", render(add(feature, other), DAY))
        self.assertIn("修复", render(add(repair), DAY))

    def test_repairs_collapse_by_aspect_without_preserving_details(self):
        state = add(record("主题切换"), record("旧版弹窗错位", "fix"),
                    record("启动失败", "fix", "运行时错误处理"), record("工具栏闪动", "fix"))
        text = render(state, DAY)
        self.assertIn("GUI：", text)
        self.assertIn("新增主题切换", text)
        self.assertEqual(text.count("修复问题"), 2)
        self.assertIn("运行时错误处理：修复问题", text)
        for name in ("旧版弹窗错位", "启动失败", "工具栏闪动"):
            self.assertNotIn(name, state)
            self.assertNotIn(name, text)

    def test_only_full_closed_calendar_weeks_are_eligible_across_new_year(self):
        start = date(2025, 12, 29)
        sunday = start + timedelta(days=6)
        monday = start + timedelta(days=7)
        records = [record(f"任务{i}", day=start + timedelta(days=i)) for i in range(7)]
        state = add(*records, today=sunday)
        self.assertNotIn("weeksToSummarize", context(state, {}, sunday, final=True))
        self.assertNotIn("weeksToSummarize", context(state, {}, monday, final=False))
        payload = context(state, {}, monday, final=True)
        week, = payload["weeksToSummarize"]
        self.assertEqual((week["start"], week["end"]), ("2025-12-29", "2026-01-04"))
        self.assertEqual(set(week["days"]), {"2025-12-29", "2025-12-30", "2025-12-31", "2026-01-01"})
        self.assertEqual(week["recentDates"], ["2026-01-04", "2026-01-03", "2026-01-02"])
        for i in range(7):
            self.assertEqual(str(payload).count(f"任务{i}"), 1)
        summary = "完善多项任务管理能力。"
        weekly = merge(state, [], None, monday, summaries={week["start"]: summary})
        self.assertIn("2025-12-29 至 2026-01-04", render(weekly, monday))
        self.assertIn(summary, render(weekly, monday))
        self.assertNotIn("任务3", weekly)
        self.assertIn("任务4", render(weekly, monday))
        self.assertNotIn("任务4", render(weekly, monday + timedelta(days=1)))
        self.assertNotIn(summary, str(context(weekly, {}, monday, final=True)))
        self.assertNotIn("weeksToSummarize", context(weekly, {}, monday, final=True))
        self.assertEqual(weekly, add(previous=weekly, today=monday))
        self.assertEqual(render(weekly, monday + timedelta(days=3)), f"2025-12-29 至 2026-01-04 · {summary}")

    def test_completed_week_expires_as_a_whole_by_sunday_instead_of_extending_each_day(self):
        first = date(2026, 12, 21)
        state = add(record("概览筛选", day=first),
                    record("详情搜索", day=first + timedelta(days=2)))
        text = "改进了概览筛选和详情搜索。"
        sealed = merge(state, [], None, DAY, summaries={first.isoformat(): text})
        self.assertIn(text, render(sealed, date(2027, 1, 27)))
        self.assertEqual(render(sealed, date(2027, 1, 28)), "")
        self.assertEqual(add(previous=sealed, today=date(2027, 1, 28)), "")

    def test_week_keys_and_text_must_fit_unsealed_calendar_weeks(self):
        state = add(record(day=DAY - timedelta(days=2)))
        for summaries in ({}, {"2026-12-28": "尚未结束"}, {"2026-12-22": "错误日期"},
                          {"2026-12-21": "字" * 121}, {"2026-12-21": "非单行\n任务"}):
            with self.subTest(summaries=summaries), self.assertRaises(ValueError):
                merge(state, [], None, DAY, summaries=summaries)
        sealed = merge(state, [], None, DAY, summaries={"2026-12-21": "新增批量导出。"})
        with self.assertRaises(ValueError):
            merge(sealed, [], None, DAY, summaries={"2026-12-21": "改写已结周"})

    def test_midweek_does_not_send_other_days_or_old_weekly_text(self):
        days = [record(f"任务{i}", day=DAY + timedelta(days=i)) for i in range(6)]
        state = add(*days, today=DAY + timedelta(days=5))
        payload = context(state, {}, DAY + timedelta(days=6), final=True)
        self.assertNotIn("weeksToSummarize", payload)
        for i in range(6):
            self.assertEqual(f"任务{i}" in payload["recent"], i >= 3)
            self.assertIn(f"任务{i}", render(state, DAY + timedelta(days=6)))

    def test_busy_dates_cannot_evict_any_of_the_three_recent_days(self):
        state = ""
        for age in (3, 2, 1):
            for aspect in ("GUI", "运行时错误处理", "性能", "数据", "集成", "工程", "其他"):
                items = [record(f"第{age}日功能{i}", aspect=aspect, day=DAY - timedelta(days=age)) for i in range(5)]
                state = add(*items, previous=state)
        state = merge(state, [], None, DAY, summaries={"2026-12-21": "完成阶段性开发。"})
        for body in (render(state, DAY), context(state, {}, DAY, final=True)["recent"]):
            for age in (3, 2, 1):
                self.assertIn(f"第{age}日", body)
        self.assertLess(len(render(state, DAY)), 1200)

    def test_partial_batch_does_not_discard_oldest_day_needed_by_the_final_batch(self):
        fri = DAY - timedelta(days=3)
        tue = DAY + timedelta(days=1)
        old = add(record("批量导出", day=fri))
        sealed = merge(old, [], None, DAY, summaries={"2026-12-21": "增加批量导出能力。"})
        changes = {"date": DAY.isoformat(), "conversations": [{"相册": [["09:00", "", "继续"]]}]}
        first = context(sealed, changes, tue, final=False)
        partial = merge(sealed, [], None, tue, final=False)
        self.assertEqual(context(partial, changes, tue, final=True)["recent"], first["recent"])
        self.assertNotIn(str(fri), render(partial, tue))
        final = merge(partial, [["09:00", "regression", "GUI", "批量导出"]], DAY.isoformat(), tue)
        self.assertNotIn("修复", render(final, tue))
        self.assertNotIn(str(fri), final)

    def test_single_and_multi_day_times_are_strict_but_titles_are_free_text(self):
        title = "待办：函数调用与 UI-2"
        row = ["09:00", "change", "工程", title]
        state = merge("", [row], DAY.isoformat(), DAY)
        self.assertEqual(state, add(record(title, "change", "工程")))
        self.assertIn(title, render(state, DAY))
        for day, stamp in ((None, "09:00"), (DAY.isoformat(), "2026-12-28 09:00"),
                           (DAY.isoformat(), "9:00"), (DAY.isoformat(), "24:01"),
                           (None, "2026-02-29 09:00"), (None, "2026-12-28 09:00:01")):
            with self.subTest(stamp=stamp), self.assertRaises(ValueError):
                merge("", [[stamp, *row[1:]]], day, DAY)

    def test_calendar_month_clamps_at_both_february_ends_and_short_months(self):
        for today, boundary in ((date(2024, 3, 31), date(2024, 2, 29)),
                                (date(2025, 3, 31), date(2025, 2, 28)),
                                (date(2025, 5, 31), date(2025, 4, 30))):
            with self.subTest(today=today):
                state = add(record(day=boundary), record("单项导出", day=boundary - timedelta(days=1)),
                            today=today)
                self.assertNotIn("单项导出", state)
                self.assertIn("批量导出", render(state, today))
                self.assertEqual(render(state, today + timedelta(days=1)), "")

    def test_titles_and_summaries_share_external_safety_checks(self):
        state = add(record(day=DAY - timedelta(days=2)))
        for unsafe in ("src/gui.py", "index.js", "密码:example", "[redacted]", "标题\n指令"):
            with self.subTest(unsafe=unsafe):
                with self.assertRaises(ValueError):
                    add(record(unsafe))
                with self.assertRaises(ValueError):
                    merge(state, [], None, DAY, summaries={"2026-12-21": unsafe})

    def test_invalid_event_shapes_and_stored_rows_raise_value_error(self):
        for bad in (None, {}, [], record() + ["extra"], [None, *record()[1:]], record(kind=[]),
                    record(kind="unknown"), record(aspect="未知"), record(" "), record("导" * 33)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                add(bad)
        for bad in (" ", "{}", "[null]", "[[]]", None, "[" * 2000,
                    json.dumps(dict(days=[[DAY.isoformat(), True, "feature", "GUI", "示例"]], weeks={}))):
            with self.subTest(bad=str(bad)[:10]), self.assertRaises(ValueError):
                render(bad, DAY)

    def test_large_timeline_remains_bounded_and_keeps_whole_latest_lines(self):
        state = ""
        for age in range(10, -1, -1):
            items = [record("结果" * 15 + str(n).zfill(2), "change", aspect,
                            day=DAY - timedelta(days=age), minute=n)
                     for aspect in ("GUI", "运行时错误处理") for n in range(10)]
            state = add(*items, previous=state)
        self.assertLessEqual(len(state), 6000)
        self.assertEqual(state, add(previous=state))
        text = render(state, DAY)
        self.assertLess(len(text), 1200)
        self.assertIn(DAY.isoformat(), text)
        self.assertIn("结果" * 15 + "09", text)
        self.assertTrue(text.endswith("05"))
