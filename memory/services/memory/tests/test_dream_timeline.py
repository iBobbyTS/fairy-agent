"""Timeline tests use only synthetic final answers and caller-supplied local dates."""
from datetime import date, timedelta
import json
import unittest

from dream_timeline import context, merge, render


DAY = date(2026, 12, 28)
HOUR = 3_600_000


def record(title="批量导出", kind="feature", aspect="GUI", day=DAY, offset=0, quote=None):
    text = quote or {
        "feature": f"已新增{title}。",
        "fix": f"已修复{title}。",
        "regression": f"已修复{title}新引入的卡顿。",
        "change": f"已改进{title}。",
    }[kind]
    at = (day - date(1970, 1, 1)).days * 24 * HOUR + offset
    return (dict(kind=kind, aspect=aspect, quote=text, title=title),
            dict(assistant=text, user="请排查", localDate=day.isoformat(), at=at))


def add(*records, previous="", today=DAY):
    refs, events = {}, []
    for i, (event, source) in enumerate(records):
        ref = f"ref-{i}"
        events.append(dict(event, ref=ref))
        refs[ref] = source
    return merge(previous, events, refs, today)


class Timeline(unittest.TestCase):
    def test_empty_and_replayed_batches_do_not_create_extra_rows(self):
        self.assertEqual(add(), "")
        self.assertEqual(render("", DAY), "")
        state = add(record(), record())
        self.assertEqual(add(record(), previous=state), state)
        self.assertEqual(render(state, DAY), "2026-12-28 · GUI：新增批量导出")

    def test_fold_by_explicit_feature_and_elapsed_ms_not_day_or_aspect(self):
        start = DAY - timedelta(days=3)
        feature = record(day=start)
        repair = record(kind="regression", aspect="性能")
        state = add(feature, today=start)
        folded = add(repair, previous=state)
        self.assertEqual(folded, state)
        self.assertEqual(add(repair, feature), state)
        self.assertNotIn("批量导出", add(repair))
        for other in (record(kind="regression", offset=1),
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
        self.assertNotIn("weeksToSummarize", context(state, [], sunday, final=True))
        self.assertNotIn("weeksToSummarize", context(state, [], monday, final=False))
        payload = context(state, [], monday, final=True)
        week, = payload["weeksToSummarize"]
        self.assertEqual((week["start"], week["end"]), ("2025-12-29", "2026-01-04"))
        self.assertEqual(set(week["days"]), {"2025-12-29", "2025-12-30", "2025-12-31", "2026-01-01"})
        self.assertEqual(week["recentDates"], ["2026-01-04", "2026-01-03", "2026-01-02"])
        for i in range(7):
            self.assertEqual(str(payload).count(f"任务{i}"), 1)
        summary = "完善多项任务管理能力。"
        weekly = merge(state, [], {}, monday, summaries={week["start"]: summary})
        self.assertIn("2025-12-29 至 2026-01-04", render(weekly, monday))
        self.assertIn(summary, render(weekly, monday))
        self.assertNotIn("任务3", weekly)
        self.assertIn("任务4", render(weekly, monday))
        self.assertNotIn("任务4", render(weekly, monday + timedelta(days=1)))
        self.assertNotIn(summary, str(context(weekly, [], monday, final=True)))
        self.assertNotIn("weeksToSummarize", context(weekly, [], monday, final=True))
        self.assertEqual(weekly, add(previous=weekly, today=monday))
        self.assertEqual(render(weekly, monday + timedelta(days=3)), f"2025-12-29 至 2026-01-04 · {summary}")

    def test_completed_week_expires_as_a_whole_by_sunday_instead_of_extending_each_day(self):
        first = date(2026, 12, 21)
        state = add(record("概览筛选", day=first, offset=-HOUR),
                    record("详情搜索", day=first + timedelta(days=2), offset=-HOUR))
        text = "改进了概览筛选和详情搜索。"
        sealed = merge(state, [], {}, DAY, summaries={first.isoformat(): text})
        self.assertIn(text, render(sealed, date(2027, 1, 27)))
        self.assertEqual(render(sealed, date(2027, 1, 28)), "")
        self.assertEqual(add(previous=sealed, today=date(2027, 1, 28)), "")

    def test_no_rolling_or_unconfirmed_weekly_text(self):
        state = add(record(day=DAY - timedelta(days=2)))
        for summaries in ({}, {"2026-12-28": "尚未结束"}, {"2026-12-22": "错误日期"},
                          {"2026-12-21": "字" * 121}, {"2026-12-21": "非单行\n任务"}):
            with self.subTest(summaries=summaries), self.assertRaises(ValueError):
                merge(state, [], {}, DAY, summaries=summaries)
        sealed = merge(state, [], {}, DAY, summaries={"2026-12-21": "新增批量导出。"})
        with self.assertRaises(ValueError):
            merge(sealed, [], {}, DAY, summaries={"2026-12-21": "改写已结周"})

    def test_midweek_does_not_send_other_days_or_old_weekly_text(self):
        days = [record(f"任务{i}", day=DAY + timedelta(days=i)) for i in range(6)]
        state = add(*days, today=DAY + timedelta(days=5))
        payload = context(state, [], DAY + timedelta(days=6), final=True)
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
        state = merge(state, [], {}, DAY, summaries={"2026-12-21": "完成阶段性开发。"})
        for body in (render(state, DAY), context(state, [], DAY, final=True)["recent"]):
            for age in (3, 2, 1):
                self.assertIn(f"第{age}日", body)
        self.assertLess(len(render(state, DAY)), 1200)

    def test_partial_batch_does_not_discard_oldest_day_needed_by_the_final_batch(self):
        fri = DAY - timedelta(days=3)
        tue = DAY + timedelta(days=1)
        old = add(record("批量导出", day=fri))
        sealed = merge(old, [], {}, DAY, summaries={"2026-12-21": "增加批量导出能力。"})
        changes = [{"ref": "1", "at": f"{DAY} 09:00"}]
        first = context(sealed, changes, tue, final=False)
        partial = merge(sealed, [], {}, tue, final=False)
        self.assertEqual(context(partial, changes, tue, final=True)["recent"], first["recent"])
        self.assertNotIn(str(fri), render(partial, tue))
        event, source = record(kind="regression", day=DAY)
        final = merge(partial, [dict(event, ref="1")], {"1":source}, tue)
        self.assertNotIn("修复", render(final, tue))
        self.assertNotIn(str(fri), final)

    def test_regression_requires_the_named_feature_to_be_the_cause(self):
        with self.assertRaises(ValueError):
            add(record(kind="regression", quote="已修复单项上传新引入的批量导出错误。"))

    def test_completed_results_but_not_task_labels(self):
        self.assertIn("批量导出", add(record(quote="新增了批量导出。")))
        self.assertIn("Batch export", add(record("Batch export", quote="Added Batch export.")))
        for quote in ("新增批量导出", "明天新增批量导出。", "假设已新增批量导出。", "尚未实现批量导出。",
                      "并非已新增批量导出。", "是否已新增批量导出？", "已新增批量导出失败。"):
            with self.subTest(quote=quote), self.assertRaises(ValueError):
                add(record(quote=quote))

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

    def test_only_contiguous_final_result_evidence_is_accepted(self):
        event, source = record(quote="已新增批量导出")
        for answer in ("", "查看批量导出", "计划新增批量导出。", "并非已新增批量导出。",
                       "已新增批量导出？", "如果已新增批量导出，用户会更方便。", "新增了批量导出。",
                       "没有新增批量导出", "下一步新增批量导出。", "用户要求新增批量导出。",
                       "新增批量导出尚未完成。", "不能确定是否新增批量导出。"):
            with self.subTest(answer=answer), self.assertRaises(ValueError):
                add((event, dict(source, user=event["quote"], assistant=answer)))
        with self.assertRaises(ValueError):
            add(record(kind="regression", quote="已修复批量导出卡顿。"))
        with self.assertRaises(ValueError):
            add(record(kind="feature", quote="已修复批量导出卡顿。"))
        with self.assertRaises(ValueError):
            add(record(title="批量下载", quote="已新增批量导出。"))

    def test_no_paths_technical_details_or_quote_bodies_survive(self):
        for title in ("src/gui.py", "index.js", "send_event", "open()", "变量名", "函数调用",
                      "a2ed432a", "标题\n指令", "导" * 33):
            with self.subTest(title=title), self.assertRaises(ValueError):
                add(record(title))
        item = record(quote="已新增批量导出，具体见 src/gui.py。")
        state = add(item)
        for value in ("src", "gui.py", "ref-0", "具体见", "请排查"):
            self.assertNotIn(value, state)
            self.assertNotIn(value, render(state, DAY))

    def test_invalid_events_references_and_stored_rows_raise_value_error(self):
        event, source = record()
        for update in ({"extra": ""}, {"kind": []}, {"quote": None}, {"aspect": "鬼话"}):
            with self.subTest(update=update), self.assertRaises(ValueError):
                add((dict(event, **update), source))
        for update in ({"localDate": "2026-02-29"}, {"at": True}, {"assistant": None}):
            with self.subTest(update=update), self.assertRaises(ValueError):
                add((event, dict(source, **update)))
        with self.assertRaises(ValueError):
            merge("", [dict(event, ref="missing")], {}, DAY)
        for bad in (" ", "{}", "[null]", "[[]]", None, "["*2000,
                    json.dumps([[DAY.isoformat(), 0, "fix", "GUI", "a/b"]])):
            with self.subTest(bad=str(bad)[:10]), self.assertRaises(ValueError):
                render(bad, DAY)

    def test_large_timeline_remains_bounded_and_keeps_whole_latest_lines(self):
        state = ""
        for age in range(10, -1, -1):
            items = [record("结果" * 15 + str(n).zfill(2), "change", aspect,
                            day=DAY - timedelta(days=age), offset=n)
                     for aspect in ("GUI", "运行时错误处理") for n in range(10)]
            state = add(*items, previous=state)
        self.assertLessEqual(len(state), 6000)
        self.assertEqual(state, add(previous=state))
        text = render(state, DAY)
        self.assertLess(len(text), 1200)
        self.assertIn(DAY.isoformat(), text)
        self.assertIn("结果" * 15 + "09", text)
        self.assertTrue(text.endswith("05"))
