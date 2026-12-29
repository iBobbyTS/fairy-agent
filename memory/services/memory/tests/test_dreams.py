import os
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

from dreams import DAY, DreamStore


def turns(payload):
    return [row for conversation in payload["conversations"] for row in next(iter(conversation.values()))]


def summarize(system, payload):
    """Fixtures use title=content turns and copy changed articles to rollups."""
    if "notebooks" in payload:
        return {"items": {k: v for book in payload["notebooks"] for k, v in book.items()}}
    items = {}
    for _, user, assistant in turns(payload):
        title, _, content = (user or assistant).partition("=")
        if content:
            items[title] = content
    if "近期目标" in items:
        return {"items": items, "events": []}
    return {"items": items}


class DreamStoreTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(time.tzset)
        self.enterContext(patch.dict(os.environ, TZ="UTC0"))
        time.tzset()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "dream.sqlite"
        self.model = Mock(side_effect=summarize)
        self.store = DreamStore(self.path, self.model)
        self.seq = 0

    def chat(self, operation, **data):
        return self.store.request("chat", operation, data)

    def ingest(self, user, role="chat", scope="a", thread="t", **kwargs):
        self.seq += 1
        data = dict(scope=scope, user=user, assistant="", threadId=thread, eventId=str(self.seq),
                    branchId="b", at=self.seq) | kwargs
        self.assertEqual(self.store.request(role, "ingest", data), {"ok": True})

    def context(self, role="chat", scope="a", **kwargs):
        return self.store.request(role, "context", dict(scope=scope, **kwargs))["dreams"]

    def topics(self, space="chat:unit:a", query=""):
        return self.chat("list", space=space, query=query)["items"]

    def context_text(self, query, role="chat", scope="a"):
        return "\n".join(d["text"] for d in self.context(role, scope, query=query))

    def update(self, action, space="chat:unit:a", **data):
        result = self.chat("update", space=space, action=action, **data)
        self.assertEqual(result, {"ok": True})

    def run_now(self):
        self.assertEqual(self.store.run_due(DAY, force=True), 0)

    def payloads(self):
        return [call.args[1] for call in self.model.call_args_list]

    def contents(self, space="chat:unit:a"):
        return {row["title"]: row["content"] for row in self.topics(space)}

    def test_restart_waits_for_local_midnight_not_utc_cutoff(self):
        os.environ["TZ"] = "EST5"
        self.ingest("first=alpha", at=DAY - 1)
        self.ingest("late=beta", at=DAY + 1)
        midnight = DAY + 5 * 3_600_000
        for _ in range(2):
            self.store = DreamStore(self.path, self.model)
            self.assertEqual(self.store.next_due_ms(), midnight)
            self.assertEqual(self.store.run_due(midnight - 1), 0)
            self.model.assert_not_called()
        self.assertEqual(self.store.run_due(midnight), 0)
        unit, rollup = self.payloads()
        self.assertEqual(unit["date"], "1970-01-01")
        self.assertEqual(turns(unit), [["18:59", "first=alpha", ""], ["19:00", "late=beta", ""]])
        self.assertEqual(rollup["notebooks"], [{"first": "alpha", "late": "beta"}])
        self.ingest("tomorrow=gamma", at=DAY + 2)
        self.store = DreamStore(self.path, self.model)
        self.assertEqual(self.store.next_due_ms(), midnight + DAY)

    def test_local_day_length_and_late_rollups_follow_dst(self):
        os.environ["TZ"] = "EST5EDT,M3.2.0,M11.1.0"
        for start, hours in (("2026-03-08T05:00:00Z", 23), ("2026-11-01T04:00:00Z", 25)):
            with self.subTest(start=start):
                midnight = int(datetime.fromisoformat(start).timestamp()) * 1000
                following = midnight + hours * 3_600_000
                self.ingest(f"report={hours}", at=midnight - 1)
                self.ingest(f"open={hours}", at=midnight)
                self.assertEqual(self.store.next_due_ms(), midnight)
                self.assertEqual(self.store.run_due(midnight), 0)
                self.assertEqual(self.store.next_due_ms(), following)
                self.ingest(f"late={hours}", at=midnight - 2)
                self.update("save", title="manual", content=f"changed {hours}")
                self.model.reset_mock()
                self.assertEqual(self.store.run_due(following - 1), 0)
                self.model.assert_not_called()
                self.assertEqual(self.store.run_due(following), 0)
                unit, rollup = self.payloads()
                self.assertNotIn("date", unit)
                self.assertEqual(turns(unit), [
                    [datetime.fromtimestamp((midnight - 2) / 1000).strftime("%Y-%m-%d %H:%M"), f"late={hours}", ""],
                    [datetime.fromtimestamp(midnight / 1000).strftime("%Y-%m-%d %H:%M"), f"open={hours}", ""],
                ])
                self.assertNotIn("date", rollup)
                self.assertIsNone(self.store.next_due_ms())

    def test_delayed_run_and_lazy_rollup_keep_event_date_only_in_unit(self):
        os.environ["TZ"] = "MST7"
        time.tzset()
        first = int(datetime(2026, 12, 20, 23, 58, 59).timestamp()) * 1000 + 987
        self.ingest("原有主题=内容", role="ambient", at=first)
        self.assertEqual(self.store.run_due(first + DAY), 0)
        self.model.reset_mock()
        self.ingest("新增主题=其他内容", role="ambient", at=first + 2 * DAY)
        now = int(datetime(2026, 12, 28, 14, 36, 49).timestamp()) * 1000
        self.assertEqual(self.store.run_due(now), 0)
        unit, global_view = self.payloads()
        self.assertEqual(unit["date"], "2026-12-22")
        self.assertEqual(turns(unit), [["23:58", "新增主题=其他内容", ""]])
        previous = {"main": "", "原有主题": "内容"}
        self.assertEqual(unit["previous"], previous)
        self.assertEqual(global_view, {"previous": previous, "notebooks": [{"新增主题": "其他内容"}]})
        self.context("ambient", "other")
        self.assertEqual(self.model.call_args.args[1], {
            "previous": {"main": ""}, "notebooks": [{"原有主题": "内容", "新增主题": "其他内容"}],
        })

    def test_far_future_pending_timestamp_cannot_break_deadline_calculation(self):
        os.environ["TZ"] = "CST-8"
        self.ingest("future=later", at=253402300799998)
        self.assertGreater(self.store.next_due_ms(), 253402300799998)

    def test_utc_day_retry_and_restart_receipts(self):
        self.ingest("近期目标=alpha", "code", at=DAY - 1)
        self.ingest("近期目标=beta", "code", at=DAY)
        self.ingest("近期目标=forged", "code", eventId="1")
        self.assertEqual(self.store.run_due(DAY - 1), 0)
        self.model.assert_not_called()
        self.model.side_effect = RuntimeError()
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual(self.context("code"), [])
        self.model.side_effect = summarize
        self.store = DreamStore(self.path, self.model)
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual(self.model.call_args_list[0].args[1], self.model.call_args_list[1].args[1])
        first = self.model.call_args.args[1]
        self.assertEqual(first["date"], "1970-01-01")
        self.assertEqual(first["previous"], {})
        self.assertEqual(turns(first), [["23:59", "近期目标=alpha", ""]])
        self.assertIn("alpha", self.context("code")[0]["text"])
        self.ingest("近期目标=replay", "code", eventId="1")
        self.ingest("近期目标=offline", "code", at=1)
        self.assertEqual(self.store.run_due(DAY + 1), 0)
        self.assertEqual(self.model.call_count, 2)
        self.assertEqual(self.store.run_due(DAY * 2), 0)
        batch = self.model.call_args.args[1]
        self.assertNotIn("date", batch)
        self.assertEqual(turns(batch), [["1970-01-01 00:00", "近期目标=offline", ""],
                                        ["1970-01-02 00:00", "近期目标=beta", ""]])
        self.assertEqual(batch["previous"], {"近期目标": "alpha"})
        self.assertEqual({r["content"] for r in self.topics("code:unit:a")}, {"beta"})
        self.run_now()
        self.assertEqual(self.model.call_count, 3)

    def test_distinct_units_before_globals_and_role_visibility(self):
        self.ingest("近期目标=sample-project", "code", "p")
        self.ingest("main=loose", scope="unfiled", thread="other")
        self.ingest("main=family", scope="a", eventId="receipt")
        self.ingest("main=bad", scope="b", eventId="receipt")
        self.ingest("main=news", "ambient", "x", eventId="receipt")

        def rewrite_family(system, payload):
            if len(payload.get("notebooks", [])) == 2:
                return {"items": {"main": "family overview"}}
            return summarize(system, payload)

        self.model.side_effect = rewrite_family
        self.run_now()
        *units, ambient, chat = self.payloads()
        self.assertCountEqual([turns(unit)[0][1] for unit in units],
                              ["main=news", "main=family", "main=loose", "近期目标=sample-project"])
        self.assertEqual(ambient["notebooks"], [{"main": "news"}])
        self.assertCountEqual(chat["notebooks"], [{"main": "loose"}, {"main": "family"}])
        self.assertFalse(self.topics("chat:unit:b"))
        self.assertEqual([d["id"] for d in self.context()],
                         ["code:global", "ambient:global", "chat:global", "chat:unit:a"])
        self.assertEqual([d["id"] for d in self.context(scope="unfiled")],
                         ["code:global", "ambient:global", "chat:global"])
        self.assertEqual([d["id"] for d in self.context("code", "p")], ["code:unit:p"])
        self.assertEqual(self.context("code", "q", query="sample"), [])
        self.assertNotIn("family", self.context_text("family", "code", "p"))
        self.assertEqual([d["id"] for d in self.context("ambient", "x")],
                         ["chat:global", "code:global", "ambient:unit:x"])

    def test_ambient_other_lazy_excludes_self_and_refreshes_only_on_peer_changes(self):
        self.ingest("main=local", "ambient", "x")
        self.ingest("main=remote", "ambient", "y")
        self.run_now()
        self.assertEqual(self.model.call_count, 3)
        self.assertFalse(self.topics("ambient:other:x"))
        own, other = self.context("ambient", "x")
        self.assertIn("local", own["text"])
        self.assertEqual(other["id"], "ambient:other:x")
        self.assertIn("remote", other["text"])
        self.assertEqual(self.model.call_args.args[1], {"previous": {"main": ""}, "notebooks": [{"main": "remote"}]})
        self.ingest("main=revised", "ambient", "x")
        self.run_now()
        self.model.reset_mock()
        self.assertEqual(self.context("ambient", "x")[1], other)
        self.model.assert_not_called()
        self.ingest("main=corrected", "ambient", "y")
        self.run_now()
        self.assertIsNone(self.store.next_due_ms())
        self.model.reset_mock()
        newer = self.context("ambient", "x")[1]
        self.assertNotEqual(newer["version"], other["version"])
        self.assertIn("corrected", newer["text"])
        self.assertEqual(self.payloads(), [{"previous": {"main": "remote"}, "notebooks": [{"main": "corrected"}]}])
        self.update("save", "ambient:other:x", title="main", content="independent")
        self.assertIn("independent", self.context("ambient", "x")[1]["text"])
        self.assertEqual(self.contents("ambient:unit:y"), {"main": "corrected"})

    def test_invalid_batch_is_atomic_and_rollup_retries_only_its_own_changes(self):
        self.ingest("brand=Blue")
        self.ingest("paper=White")
        for invalid in ({}, {"items": "oops"}, {"items": []}, {"items": {"brand": "Blue", "main": None}},
                        {"items": {"brand": "Blue", "paper": 1}}, {"items": {"brand": "Blue", "paper": {}}},
                        {"items": {"brand": "Blue", "paper": "字" * 1201}}, {"items": {"brand": "Blue", "题" * 49: "x"}}):
            with self.subTest(invalid=invalid):
                self.model.side_effect = lambda system, payload: invalid
                self.assertEqual(self.store.run_due(DAY), 1)
                self.assertFalse(self.topics())
                self.assertFalse(self.context())
        self.model.side_effect = lambda system, payload: (
            summarize(system, payload) if "conversations" in payload else {"items": {"main": None}})
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual(self.contents(), {"main": "", "brand": "Blue", "paper": "White"})
        self.assertFalse(self.topics("chat:global"))
        self.store = DreamStore(self.path, self.model)
        self.model.reset_mock()
        self.model.side_effect = summarize
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual(self.payloads(), [{
            "previous": {"main": ""}, "notebooks": [{"brand": "Blue", "paper": "White"}],
        }])
        self.assertEqual(self.contents("chat:global"), self.contents())

    def test_same_title_does_not_merge_distinct_threads_or_branches(self):
        self.ingest("first", conversationTitle="校样")
        self.ingest("fork", conversationTitle="校样", branchId="fork")
        self.ingest("elsewhere", conversationTitle="校样", thread="another")
        self.ingest("next", conversationTitle="校样")
        self.run_now()
        self.assertEqual(self.payloads(), [{
            "date": "1970-01-01", "previous": {"main": ""},
            "conversations": [{"校样": [["00:00", "first", ""], ["00:00", "next", ""]]},
                              {"校样": [["00:00", "fork", ""]]}, {"校样": [["00:00", "elsewhere", ""]]}],
        }])

    def test_format_repair_reuses_input_and_commits_only_the_corrected_delta(self):
        self.ingest("草稿")
        self.model.side_effect = [
            {"items": {"main": None, "专题": "失败的部分写入"}},
            {"items": {"main": "修订后"}},
            {"items": {}},
        ]
        self.run_now()
        first, repaired, rollup = self.payloads()
        self.assertEqual(first, repaired)
        self.assertEqual(self.contents(), {"main": "修订后"})
        self.assertEqual(rollup["notebooks"], [{"main": "修订后"}])

    def test_short_synthesis_uses_raw_turns_only_in_unit_and_preferences_only_in_prompt(self):
        preference = "回答应简练"
        self.chat("preferences", revision=0, content=preference)
        self.ingest("", assistant="选项一白色，选项二红色", conversationTitle="校样")
        self.ingest("第二个", conversationTitle="校样")
        self.model.side_effect = [{"items": {"main": "选择红色"}}, {"items": {}}]
        self.run_now()
        unit, global_view = self.payloads()
        self.assertEqual(unit, {
            "date": "1970-01-01", "previous": {"main": ""},
            "conversations": [{"校样": [["00:00", "", "选项一白色，选项二红色"], ["00:00", "第二个", ""]]}],
        })
        self.assertEqual(global_view, {"previous": {"main": ""}, "notebooks": [{"main": "选择红色"}]})
        for call in self.model.call_args_list:
            self.assertIn(preference, call.args[0])
        self.assertEqual(self.context()[0]["text"], "【main】选择红色")

    def test_manual_unfiled_and_global_edits_are_independent_of_routes(self):
        self.update("save", "chat:unit:unfiled", title="theme", content="mint")
        view, = self.context(scope="unfiled", query="mint")
        self.assertEqual(view["id"], "chat:global")
        self.assertIn("mint", view["text"])
        global_id = self.topics("chat:global", "mint")[0]["id"]
        self.update("save", "chat:global", id=global_id, content="sable")
        self.chat("move", threadId="t", scope="a")
        self.assertFalse(self.topics("chat:unit:a"))
        self.assertEqual(self.contents("chat:unit:unfiled")["theme"], "mint")
        self.assertEqual(self.contents("chat:global")["theme"], "sable")
        self.update("forget", "chat:global", title="theme")
        self.assertNotIn("theme", self.contents("chat:global"))
        self.assertEqual(self.contents("chat:unit:unfiled")["theme"], "mint")

    def test_global_synthesis_edit_and_forget_never_mutate_backing_notebooks(self):
        self.ingest("paper=white", thread="paper")
        self.ingest("ink=blue", thread="ink", scope="b")
        self.model.side_effect = lambda system, payload: (
            {"items": {"print": "blue on white"}} if "notebooks" in payload else summarize(system, payload))
        self.run_now()
        units = ("chat:unit:a", "chat:unit:b")
        original = [self.topics(space) for space in units]
        combined, = self.topics("chat:global", "print")
        self.update("save", "chat:global", id=combined["id"], content="仅作印刷参考")
        self.store = DreamStore(self.path, self.model)
        self.assertEqual(self.contents("chat:global")["print"], "仅作印刷参考")
        self.assertEqual([self.topics(space) for space in units], original)
        self.update("forget", "chat:global", title="print")
        self.run_now()
        self.assertNotIn("print", self.contents("chat:global"))
        self.assertEqual([self.topics(space) for space in units], original)

    def test_pending_deadline_tracks_detach_without_duplicate_or_rollback_notifications(self):
        self.ingest("future=later", at=5 * DAY)
        self.ingest("earlier=first", thread="second", at=DAY + 1)
        self.assertEqual(self.store.next_due_ms(), 2 * DAY)
        self.store.schedule_changed.clear()
        self.ingest("duplicate=ignored", eventId="1", at=1)
        with self.assertRaises(KeyError):
            self.update("forget", title="missing")
        self.assertFalse(self.store.schedule_changed.is_set())
        self.chat("detach", threadId="second")
        self.assertTrue(self.store.schedule_changed.is_set())
        self.assertEqual(self.store.next_due_ms(), 6 * DAY)
        self.chat("detach", threadId="t")
        self.assertIsNone(self.store.next_due_ms())

    def test_move_and_detach_route_only_unorganized_chat_data(self):
        self.ingest("brand=blue")
        self.run_now()
        original = self.topics()
        self.ingest("topic=wood")
        for _ in range(2):
            self.chat("move", threadId="t", scope="new")
        self.store = DreamStore(self.path, self.model)
        self.ingest("late=tape")
        self.ingest("main=ambient", "ambient")
        self.run_now()
        self.assertEqual(self.topics(), original)
        moved = self.topics("chat:unit:new")
        self.assertEqual(self.contents("chat:unit:new"), {"main": "", "topic": "wood", "late": "tape"})
        self.assertEqual(self.contents("ambient:unit:a"), {"main": "ambient"})
        self.ingest("pending=discard")
        self.chat("detach", threadId="t")
        self.ingest("late=discard")
        self.model.reset_mock()
        self.run_now()
        self.model.assert_not_called()
        self.assertEqual(self.topics("chat:unit:new"), moved)
        self.assertEqual(self.topics(), original)
        self.assertFalse(self.topics("chat:global", "discard"))
        with self.assertRaises(KeyError):
            self.chat("move", threadId="t", scope="a")

    def test_move_and_detach_after_read_do_not_reject_or_replay_this_batch(self):
        self.ingest("one=moved")
        self.ingest("two=removed", thread="s")

        def reroute(system, payload):
            self.model.side_effect = summarize
            self.chat("move", threadId="t", scope="dest")
            self.chat("detach", threadId="s")
            self.ingest("three=new")
            return summarize(system, payload)

        self.model.side_effect = reroute
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual(self.contents(), {"main": "", "one": "moved", "two": "removed"})
        self.run_now()
        self.assertEqual(self.contents("chat:unit:dest"), {"main": "", "three": "new"})

    def test_one_thread_ten_days_with_a_missed_midnight_and_restart(self):
        for day in range(1, 11):
            start = int(datetime(2026, 12, day).timestamp()) * 1000
            self.ingest(f"main=第{day}天", at=start + 10 * 3600000, assistant=f"结果{day}")
            if day == 5:
                self.store = DreamStore(self.path, self.model)
                continue
            self.model.reset_mock()
            self.assertEqual(self.store.run_due(start + DAY), 0)
            self.assertEqual(self.store.run_due(start + DAY), 0)
            unit, rollup = self.payloads()
            self.assertIn("notebooks", rollup)
            self.assertEqual(len(unit["conversations"]), 1)
            if day == 6:
                self.assertNotIn("date", unit)
                self.assertEqual(turns(unit), [[f"2026-12-0{d} 10:00", f"main=第{d}天", f"结果{d}"] for d in (5, 6)])
            else:
                self.assertEqual(unit["date"], f"2026-12-{day:02d}")
                self.assertEqual(turns(unit), [["10:00", f"main=第{day}天", f"结果{day}"]])
            with self.store._db() as db:
                self.assertEqual(db.execute("SELECT count(*) FROM pending").fetchone()[0], 0)

    def test_old_values_can_return_and_unchanged_days_do_not_republish(self):
        for content, at in [("north", 10), ("south", 50), ("north", 80), ("east", 20)]:
            self.ingest("main=" + content, at=at)
            self.run_now()
            for space in ("chat:unit:a", "chat:global"):
                self.assertEqual(self.contents(space), {"main": content})
        before = self.context()
        self.model.reset_mock()
        for text in ("main=east", "no useful facts"):
            self.ingest(text)
            self.run_now()
            self.assertEqual(self.context(), before)
        self.assertEqual(self.model.call_count, 2)
        self.assertTrue(all("conversations" in p for p in self.payloads()))

    def test_management_topic_count_lookup_and_error_boundaries(self):
        for i in range(9):
            self.update("save", title=f"test-{i}", content=f"note {i}")
        first = self.chat("list", space="chat:unit:a", query="TEST")
        self.assertEqual(set(first), {"items"})
        self.assertEqual(len({item["id"] for item in first["items"]}), 9)
        self.assertEqual({row["title"]: row["content"] for row in first["items"]},
                         {f"test-{i}": f"note {i}" for i in range(9)})
        for row in first["items"]:
            self.assertEqual(set(row), {"id", "title", "content", "updatedAt"})
            self.assertEqual(datetime.fromisoformat(row["updatedAt"]).tzinfo, timezone.utc)
        with self.assertRaises(ValueError):
            self.update("save", title="overflow", content="unexpected")
        self.assertEqual(self.topics(query="TEST"), first["items"])
        self.update("save", title="test-0", content="same topic")
        self.assertEqual(self.topics(query="TEST-0")[0]["content"], "same topic")
        self.run_now()
        for space in ("chat:unit:a", "chat:global"):
            self.assertEqual(len(self.topics(space, "test")), 9)
            self.assertEqual(self.contents(space)["main"], "")
        self.assertEqual({s["id"] for s in self.chat("spaces")["spaces"]}, {"chat:global", "chat:unit:a"})
        for kwargs in ({"id": "missing"}, {"title": "absent"}):
            with self.assertRaises(KeyError):
                self.update("forget", **kwargs)
        for space in ("code:unit:x", "ambient:other:x", "chat:unit:", "code:global"):
            with self.assertRaises(ValueError):
                self.update("save", space, title="new", content="v")
        for role in ("ambient", "code"):
            for operation, data in (("spaces", {}), ("list", {"space": "chat:unit:a", "query": ""}),
                                    ("update", {"space": "chat:unit:a", "action": "forget", "title": "test-0"})):
                with self.subTest(role=role, operation=operation), self.assertRaises(ValueError):
                    self.store.request(role, operation, data)

    def test_other_timeout_and_error_still_serve_three_current_views(self):
        for role in ("chat", "code", "ambient"):
            title = "近期目标" if role == "code" else "main"
            self.ingest(title + "=known " + role, role)
        self.ingest("main=visible", "ambient", "b")
        self.run_now()
        expected = ["chat:global", "code:global", "ambient:unit:a"]
        self.model.side_effect = RuntimeError()
        self.assertEqual([r["id"] for r in self.context("ambient")], expected)
        entered, released = threading.Event(), threading.Event()
        workers = []

        def blocked(system, payload):
            workers.append(threading.current_thread())
            entered.set()
            if not released.wait(5):
                raise RuntimeError("context waited for generation")
            return summarize(system, payload)

        self.model.side_effect = blocked
        try:
            with patch("dreams.OTHER_WAIT_SECONDS", 0):
                self.assertEqual([r["id"] for r in self.context("ambient")], expected)
            self.assertTrue(entered.wait(2))
            self.assertTrue(workers[0].is_alive())
        finally:
            released.set()
            for worker in workers:
                worker.join(5)
        self.assertIn("visible", self.context("ambient")[-1]["text"])
        self.assertEqual(len(workers), 1)

    def test_multibatch_restart_retries_only_uncommitted_turns(self):
        messages = [f"近期目标=goal-{i}" for i in range(97)]
        for message in messages:
            self.ingest(message, "code", assistant="批次校验 " * 20)
        self.store = DreamStore(self.path, self.model, window=lambda: 4096)

        def interrupt(system, payload):
            if self.model.call_count == 2:
                raise TimeoutError
            return summarize(system, payload)

        self.model.side_effect = interrupt
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual(self.model.call_count, 2)
        first, interrupted = [c.args[1] for c in self.model.call_args_list]
        done = len(turns(first))
        self.assertTrue(0 < done < len(messages))
        self.assertEqual(self.contents("code:unit:a"), {"近期目标": f"goal-{done - 1}"})
        self.store = DreamStore(self.path, self.model, window=lambda: 4096)
        self.model.reset_mock()
        self.model.side_effect = summarize
        self.assertEqual(self.store.run_due(DAY), 0)
        batches = self.payloads()
        self.assertEqual(batches[0], interrupted)
        self.assertEqual([user for batch in batches for _, user, _ in turns(batch)], messages[done:])
        for batch in batches:
            self.assertEqual(batch["previous"], {"近期目标": f"goal-{done - 1}"})
            done += len(turns(batch))
        for role in ("chat", "code", "ambient"):
            current, = self.context(role)
            self.assertIn("goal-96", current["text"])
            self.assertNotIn("goal-95", current["text"])
        self.assertEqual(self.context("code", "other"), [])
        self.model.reset_mock()
        self.assertEqual(self.store.run_due(2 * DAY), 0)
        self.model.assert_not_called()

    def test_ingest_during_generation_stays_above_the_pending_watermark(self):
        self.ingest("近期目标=two", "code")

        def append_once(system, payload):
            self.ingest("近期目标=three", "code")
            self.model.side_effect = summarize
            return summarize(system, payload)

        self.model.side_effect = append_once
        self.run_now()
        self.assertEqual(self.model.call_count, 1)
        self.assertEqual(self.contents("code:unit:a"), {"近期目标": "two"})
        self.store = DreamStore(self.path, self.model)
        self.run_now()
        self.assertEqual(turns(self.model.call_args.args[1]), [["00:00", "近期目标=three", ""]])
        self.assertEqual(self.contents("code:unit:a"), {"近期目标": "three"})

    def test_character_limit_rejects_whole_write(self):
        for i in range(5):
            self.update("save", title=f"note-{i}", content="🌕" * 1200)
        previous = self.topics()
        with self.assertRaises(ValueError):
            self.update("save", title="too much", content="🌕")
        self.assertEqual(self.topics(), previous)
        self.update("save", title="note-1", content="🌕" * 1199)
        self.update("save", title="now fits", content="🌕")
        self.assertEqual(sum(len(t["content"]) for t in self.topics()), 6000)

    def test_context_selects_only_relevant_external_topics_and_never_exposes_links(self):
        self.update("save", "chat:global", title="差旅", content="出差住公司指定的宾馆")
        self.update("save", "chat:global", title="家庭", content="每周照料花园")
        self.ingest("main=请用中文")
        self.run_now()
        for role in ("chat", "ambient"):
            with self.subTest(role=role):
                main, = self.context(role, "other")
                self.assertEqual(main["text"], "【main】请用中文")
                self.assertEqual(self.context(role, "other", query="翻译：酒店"), [main])
                selected, = self.context(role, "other", query="Which hotel should we book?")
                self.assertEqual(set(selected), {"id", "version", "text"})
                self.assertEqual(selected["id"], "chat:global")
                self.assertEqual(selected["text"], main["text"] + "\n【差旅】出差住公司指定的宾馆")
                self.assertNotEqual(selected["version"], main["version"])
        self.assertEqual(self.context("code", query="酒店"), [])
        self.assertEqual(len(self.topics("chat:global", "家庭")), 1)

    def test_code_management_edits_existing_topics_and_never_exposes_navigation(self):
        now = int(time.time() * 1000)
        identity = dict(scope="a", device="a" * 36)
        task = self.store.request("code", "project-claim", identity)["task"]
        self.assertTrue(task)
        self.store.request("code", "project-complete", dict(**identity, task=task,
                           overview="版面编辑器", navigation="入口 src/layout.py"))
        self.ingest("近期目标=支持排版", "code", at=now - 2)
        self.ingest("", "code", at=now - 1, assistant="已新增批量导出。")

        def with_event(system, payload):
            result = summarize(system, payload)
            result["events"] = [[turns(payload)[-1][0], "feature", "GUI", "批量导出"]]
            return result

        self.model.side_effect = with_event
        self.assertEqual(self.store.run_due(now, force=True), 0)
        unit = "code:unit:a"
        self.assertEqual({s["id"] for s in self.chat("spaces")["spaces"]}, {unit})
        self.assertEqual(set(self.contents(unit)), {"项目简介", "近期目标", "目录导航", "近期时间线"})
        for row in self.topics(unit):
            self.assertEqual(set(row), {"id", "title", "content", "updatedAt"})
        internal, = self.context("code")
        self.assertIn("src/layout.py", internal["text"])
        self.assertNotIn("批量导出", internal["text"])
        self.assertNotIn("批量导出", self.context_text("批量导出", "code"))
        self.assertFalse(self.context("code", "sibling"))
        for role in ("chat", "ambient"):
            public, = self.context(role)
            self.assertEqual(public["id"], "code:global")
            for text in ("版面编辑器", "支持排版", "批量导出"):
                self.assertIn(text, public["text"])
            self.assertNotIn("src/layout.py", public["text"])
            self.assertNotIn("layout", self.context_text("layout", role))
            self.assertEqual(self.context(role, query="批量导出"), [public])
        for title, text in (("近期时间线", "改写"), ("任意标题", "新增"), ("项目简介", "src/layout.py")):
            with self.assertRaises(ValueError):
                self.update("save", unit, title=title, content=text)
        self.update("save", unit, title="近期目标", content="支持印刷")
        self.assertNotIn("排版", self.context_text("排版"))
        self.assertIn("印刷", self.context_text("印刷"))
        self.update("forget", unit, title="近期时间线")
        self.assertNotIn("批量导出", self.context_text("批量导出"))
        self.assertEqual(self.model.call_count, 1)

    def test_failure_blocks_only_the_affected_global(self):
        self.ingest("main=ok")
        self.ingest("main=broken", scope="b", thread="broken")
        self.ingest("近期目标=ready", "code")
        self.ingest("main=daily", "ambient")

        def partial(system, payload):
            if "conversations" in payload and turns(payload)[0][1] == "main=broken":
                raise RuntimeError()
            return summarize(system, payload)

        self.model.side_effect = partial
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual([r["id"] for r in self.context()], ["code:global", "ambient:global", "chat:unit:a"])
        self.model.side_effect = summarize
        self.model.reset_mock()
        self.assertEqual(self.store.run_due(DAY), 0)
        unit, rollup = self.payloads()
        self.assertEqual(turns(unit)[0][1], "main=broken")
        self.assertCountEqual(rollup["notebooks"], [{"main": "ok"}, {"main": "broken"}])

    def test_failed_manual_write_does_not_consume_pending_message(self):
        self.ingest("topic=usable")
        with self.assertRaises(ValueError):
            self.update("save", title="topic", content="x" * 1201)
        self.assertFalse(self.topics())
        self.run_now()
        self.assertEqual(self.contents(), {"main": "", "topic": "usable"})

    def test_empty_global_delta_preserves_global_and_commits_local_change(self):
        self.ingest("main=blue")
        self.run_now()
        before = self.topics("chat:global")
        self.model.side_effect = [{"items": {"main": "amber"}}, {"items": {}}]
        self.ingest("main=amber")
        self.run_now()
        self.assertEqual(self.topics("chat:global"), before)
        self.assertEqual(self.contents(), {"main": "amber"})
        self.assertEqual(self.context(scope="unfiled")[0]["text"], "【main】blue")
        self.model.reset_mock()
        self.run_now()
        self.model.assert_not_called()

    def test_context_deduplicates_identical_articles_but_management_keeps_both_copies(self):
        self.ingest("main=KeepBlue")
        self.run_now()
        self.update("save", title="main", content="KeepGray")
        self.run_now()
        for role in ("chat", "ambient"):
            view, = self.context(role)
            self.assertEqual(view["text"], "【main】KeepGray")
        for space in ("chat:unit:a", "chat:global"):
            self.assertEqual(self.contents(space), {"main": "KeepGray"})
