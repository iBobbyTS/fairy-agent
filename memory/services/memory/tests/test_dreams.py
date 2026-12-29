import json
import os
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

from dream_api import validate
from dreams import DAY, DreamStore


def summarize(system, payload):
    """Unit fixtures are title=content; the rollup preserves the selected topic and its witnesses."""
    items = {}
    unit = ":unit:" in payload["space"]
    for row in payload["changes"]:
        if unit:
            title, _, content = (row["user"] or row["assistant"]).partition("=")
            if not content:
                continue
        else:
            title, content = row["title"], row["content"]
        if title not in items or items[title]["content"] != content:
            items[title] = dict(title=title, content=content, refs=[])
            if unit:
                items[title]["quotes"] = []
            if not payload["space"].startswith("code:"):
                items[title]["kind"] = "core"
        items[title]["refs"].append(row["ref"])
        if unit:
            items[title]["quotes"].append(content)
    used = {ref for item in items.values() for ref in item["refs"]}
    result = {"items": list(items.values()), "ignored": [r["ref"] for r in payload["changes"] if r["ref"] not in used]}
    if payload["space"].startswith("code:"):
        result["events"] = []
    return result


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
                    branchId="b", messageId=self.seq, at=self.seq) | kwargs
        self.assertEqual(self.store.request(role, "ingest", data), {"ok": True})

    def context(self, role="chat", scope="a", **kwargs):
        return self.store.request(role, "context", dict(scope=scope, **kwargs))["dreams"]

    def topics(self, space="chat:unit:a", query=""):
        return self.chat("list", space=space, query=query)["items"]

    def context_text(self, query, role="chat", scope="a"):
        return "\n".join(d["text"] for d in self.context(role, scope, query=query))

    def update(self, action, space="chat:unit:a", **data):
        result = self.chat("update", space=space, action=action, **data)
        self.assertIs(result["ok"], True)
        self.assertIsInstance(result["sources"], list)
        return result["sources"]

    def run_now(self):
        self.assertEqual(self.store.run_due(DAY, force=True), 0)

    def spaces_called(self):
        return [c.args[1]["space"] for c in self.model.call_args_list]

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
        self.assertEqual(self.spaces_called(), ["chat:unit:a", "chat:global"])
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
                self.assertEqual(self.spaces_called(), ["chat:unit:a", "chat:global"])
                self.assertEqual([r["at"] for r in self.model.call_args_list[0].args[1]["changes"]],
                                 [datetime.fromtimestamp((midnight - 2) / 1000).strftime("%Y-%m-%d %H:%M"),
                                  datetime.fromtimestamp(midnight / 1000).strftime("%Y-%m-%d %H:%M")])
                self.assertIsNone(self.store.next_due_ms())

    def test_delayed_run_and_lazy_rollup_use_local_minutes_without_losing_source_precision(self):
        os.environ["TZ"] = "MST7"
        time.tzset()
        first = int(datetime(2026, 12, 20, 23, 58, 59).timestamp()) * 1000 + 987
        self.ingest("原有主题=内容", role="ambient", at=first)
        self.assertEqual(self.store.run_due(first + DAY), 0)
        self.model.reset_mock()
        self.ingest("新增主题=其他内容", role="ambient", at=first + 2 * DAY)
        now = int(datetime(2026, 12, 28, 14, 36, 49).timestamp()) * 1000
        self.assertEqual(self.store.run_due(now), 0)
        self.assertEqual(self.spaces_called(), ["ambient:unit:a", "ambient:global"])
        for call in self.model.call_args_list:
            payload = call.args[1]
            self.assertEqual(payload["currentDate"], "2026-12-28 14:36")
            self.assertEqual(payload["changes"][0]["at"], "2026-12-22 23:58")
            self.assertEqual(payload["previous"][0]["at"], "2026-12-20 23:58")
            self.assertNotIn(str(first), json.dumps(payload))
        with patch("dreams.time.time", return_value=now / 1000 + 3600):
            self.context("ambient", "other")
        lazy = self.model.call_args.args[1]
        self.assertEqual(lazy["space"], "ambient:other:other")
        self.assertEqual(lazy["currentDate"], "2026-12-28 15:36")
        self.assertEqual([r["at"] for r in lazy["changes"]], ["2026-12-20 23:58", "2026-12-22 23:58"])
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT min(at) FROM sources").fetchone()[0], first)

    def test_far_future_pending_timestamp_cannot_break_deadline_calculation(self):
        os.environ["TZ"] = "CST-8"
        self.ingest("future=later", at=253402300799998)
        self.assertGreater(self.store.next_due_ms(), 253402300799998)

    def test_utc_day_retry_and_restart_receipts(self):
        self.ingest("项目简介=alpha", "code", at=DAY - 1)
        self.ingest("近期目标=beta", "code", at=DAY)
        self.ingest("项目简介=forged", "code", eventId="1")
        self.assertEqual(self.store.run_due(DAY - 1), 0)
        self.model.assert_not_called()
        self.model.side_effect = RuntimeError()
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual(self.context("code"), [])
        self.model.side_effect = summarize
        self.store = DreamStore(self.path, self.model)
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual(self.model.call_args_list[0].args[1], self.model.call_args_list[1].args[1])
        first, = self.model.call_args.args[1]["changes"]
        self.assertEqual((first["user"], first["at"]), ("项目简介=alpha", "1970-01-01 23:59"))
        self.assertIn("alpha", self.context("code")[0]["text"])
        self.ingest("项目简介=replay", "code", eventId="1")
        self.ingest("目录导航=offline", "code", at=1)
        self.assertEqual(self.store.run_due(DAY + 1), 0)
        self.assertEqual(self.model.call_count, 2)
        self.assertEqual(self.store.run_due(DAY * 2), 0)
        batch = self.model.call_args.args[1]
        self.assertEqual([row["user"] for row in batch["changes"]], ["目录导航=offline", "近期目标=beta"])
        previous, = batch["previous"]
        self.assertEqual((previous["title"], previous["content"]), ("项目简介", "alpha"))
        self.assertNotIn("manual", previous)
        self.assertEqual({r["content"] for r in self.topics("code:unit:a")}, {"alpha", "beta", "offline"})
        self.run_now()
        self.assertEqual(self.spaces_called(), ["code:unit:a"] * 3)

    def test_distinct_units_before_globals_visibility_and_lineage(self):
        for role, scope, name in [("code", "p", "project"), ("chat", "unfiled", "loose"),
                                  ("chat", "a", "family"), ("ambient", "x", "news")]:
            title = "项目简介" if role == "code" else name
            self.ingest(f"{title}=sample-{name}", role, scope, eventId=scope)
        self.ingest("duplicate=bad", messageId=3)

        def rewrite_family(system, payload):
            result = summarize(system, payload)
            if payload["space"] == "chat:global":
                result["items"][-1]["content"] = "family overview"
            return result

        self.model.side_effect = rewrite_family
        self.run_now()
        self.assertEqual(self.spaces_called(), ["ambient:unit:x", "chat:unit:a", "chat:unit:unfiled",
                                                "code:unit:p", "ambient:global", "chat:global"])
        for call in self.model.call_args_list:
            payload = call.args[1]
            self.assertNotIn("bad", str(payload))
            if payload["space"] == "chat:global":
                self.assertEqual([r["title"] for r in payload["changes"]], ["loose", "family"])
        self.assertEqual([d["id"] for d in self.context()],
                         ["code:global", "ambient:global", "chat:global", "chat:unit:a"])
        self.assertEqual(len(self.context(scope="unfiled")), 3)
        self.assertEqual([d["id"] for d in self.context("code", "p")], ["code:unit:p"])
        self.assertEqual(self.context("code", "q", query="sample"), [])
        self.assertNotIn("family", self.context_text("family", "code", "p"))
        self.assertEqual(self.topics("code:unit:p", "project")[0]["sources"], [])
        links = [{"threadId": "t", "branchId": "b", "messageId": 3, "observedAt": 3}]
        for space in ("chat:unit:a", "chat:global"):
            family, = self.topics(space, "FAMILY")
            self.assertEqual(family["sources"], links)
        self.assertEqual([d["id"] for d in self.context("ambient", "x")],
                         ["chat:global", "code:global", "ambient:unit:x"])

    def test_ambient_other_lazy_excludes_self_and_does_not_export_sources(self):
        self.ingest("own=local", "ambient", "x")
        self.ingest("peer=remote", "ambient", "y")
        self.run_now()
        self.assertFalse(self.topics("ambient:other:x", "remote"))
        self.assertNotIn("ambient:other:x", self.spaces_called())
        own, other = self.context("ambient", "x")
        self.assertIn("remote", other["text"])
        self.assertIn("local", own["text"])
        change, = self.model.call_args.args[1]["changes"]
        self.assertEqual((change["ref"], change["title"], change["content"], change["kind"]),
                         ("1", "peer", "remote", "core"))
        self.assertTrue(change["group"])
        self.assertNotIn("sources", change)
        self.assertEqual(other["id"], "ambient:other:x")
        self.assertNotIn("sources", other)
        remote, = self.topics(other["id"], "remote")
        self.assertEqual(remote["sources"], [])
        self.ingest("own=revised", "ambient", "x")
        self.run_now()
        self.assertEqual(self.context("ambient", "x")[1], other)
        self.assertEqual(self.spaces_called().count("ambient:other:x"), 1)
        self.ingest("peer=corrected", "ambient", "y")
        self.run_now()
        self.assertIsNone(self.store.next_due_ms())  # Only an on-demand projection remains dirty.
        self.assertFalse(self.topics("ambient:other:x", "remote"))
        self.assertEqual(self.spaces_called().count("ambient:other:x"), 1)
        newer = self.context("ambient", "x")[1]
        self.assertNotEqual(newer["version"], other["version"])
        self.assertIn("corrected", newer["text"])
        self.update("forget", "ambient:unit:y", title="peer")
        self.assertEqual(len(self.context("ambient", "x")), 1)
        self.assertNotIn("corrected", self.context_text("corrected"))

    def test_other_single_flight_and_inflight_forget(self):
        self.ingest("peer=remote", "ambient", "y")
        self.run_now()
        entered, release = threading.Event(), threading.Event()

        def paused(system, payload):
            entered.set()
            release.wait(5)
            return summarize(system, payload)

        self.model.side_effect = paused
        views = []
        worker = threading.Thread(target=lambda: views.append(self.context("ambient", "x")))
        worker.start()
        try:
            self.assertTrue(entered.wait(5))
            self.assertEqual(self.context("ambient", "x"), [])
            self.assertEqual(self.spaces_called().count("ambient:other:x"), 1)
            self.update("forget", "ambient:unit:y", title="peer")
        finally:
            release.set()
            worker.join(5)
        self.assertEqual(views, [[]])
        self.assertEqual(self.context("ambient", "x"), [])

    def test_invalid_batch_is_atomic_and_rollup_retries_only_its_own_changes(self):
        self.ingest("brand=Blue")
        self.ingest("paper=White")
        blue = dict(title="brand", content="Blue", refs=["1"], quotes=["Blue"])
        white = dict(title="paper", content="White", refs=["2"], quotes=["White"])
        for invalid in ({}, {"items": "oops"}, {"items": [blue]}, {"items": [blue, white], "ignored": ["2"]},
                        {"items": [blue, dict(white, title="brand")]}, {"items": [blue, dict(white, refs=["3"])]},
                        {"items": [blue, dict(white, quotes=["Blue"])]}, {"items": [blue, dict(white, refs=[])]},
                        {"items": [blue, dict(white, content="字" * 1201)]},
                        {"items": [blue, dict(white, title="题" * 49)]},
                        {"items": [blue, dict(white, kind="episode")]}, {"items": [blue, dict(white, delete=True)]}):
            with self.subTest(invalid=invalid):
                self.model.side_effect = lambda system, payload: invalid
                self.assertEqual(self.store.run_due(DAY), 1)
                self.assertFalse(self.topics())
                self.assertFalse(self.context())
        unsupported = dict(title="combined", content="Blue on white", refs=["1", "3"])
        self.model.side_effect = lambda system, payload: (
            {"items": [blue, white]} if ":unit:" in payload["space"] else {"items": [unsupported], "ignored": ["2"]})
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual({r["title"] for r in self.topics()}, {"brand", "paper"})
        self.assertFalse(self.topics("chat:global"))
        self.store = DreamStore(self.path, self.model)
        self.model.reset_mock()
        self.model.side_effect = summarize
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual(self.spaces_called(), ["chat:global"])
        for space in ("chat:unit:a", "chat:global"):
            self.assertEqual(len(self.topics(space, "Blue")), 1)

    def test_short_synthesis_retains_multiple_sources_without_exporting_raw_inputs(self):
        self.ingest("", assistant="选项一白色，选项二红色")
        self.ingest("第二个")
        unit = dict(title="颜色", content="选择红色", refs=["1", "2"], quotes=["选项二红色", "第二个"])
        self.model.side_effect = [{"items": [unit]}, {"items": [], "ignored": ["1"]}]
        self.run_now()
        item, = self.topics(query="红色")
        self.assertEqual({s["messageId"] for s in item["sources"]}, {1, 2})
        projection = json.dumps(self.model.call_args.args[1], ensure_ascii=False)
        for hidden in ("选项一", "第二个", "threadId", "branchId", "messageId", "quotes", "sources"):
            self.assertNotIn(hidden, projection)
        self.assertNotIn("第二个", str(self.context()))

    def test_retry_quotes_once_without_relaxing_evidence(self):
        self.ingest("偏爱纯色")
        item = dict(title="风格", content="喜欢纯色", refs=["1"])
        self.model.side_effect = [{"items": [item]}, {"items": [dict(item, quotes=["错误原文"])]}]
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertFalse(self.context())
        self.assertEqual(self.model.call_count, 2)
        self.assertIn("quotes", self.model.call_args_list[0].args[0])
        self.assertEqual(self.model.call_args_list[0].args[1]["changes"], self.model.call_args.args[1]["changes"])
        self.model.side_effect = [{"items": [item]}, {"items": [dict(item, quotes=["偏爱纯色"])]},
                                  {"items": [], "ignored": ["1"]}]
        self.run_now()
        self.assertIn("喜欢纯色", self.context()[0]["text"])

    def test_retry_projects_nonbreaking_spaces_only_and_keeps_sources(self):
        self.ingest("Use blue\u00a0ink for proofs")
        self.ingest("", assistant="Completed blue\u202fink proofs")
        item = dict(title="proofs", content="Blue ink", refs=["1", "2"], quotes=["blue ink", "blue ink"])
        for unsupported in ("blue\nink", "blue  ink", "Blue ink", "blueink", "black ink"):
            invalid = dict(item, quotes=["blue ink", unsupported])
            self.model.side_effect = [{"items": [item]}, {"items": [invalid]}]
            self.assertEqual(self.store.run_due(DAY), 1)
            self.assertFalse(self.context())
        self.model.side_effect = [{"items": [item]}, {"items": [item]}, {"items": [], "ignored": ["1"]}]
        self.assertEqual(self.store.run_due(DAY), 0)
        original, retried, _ = self.model.call_args_list[-3:]
        self.assertEqual(original.args[1]["currentDate"], retried.args[1]["currentDate"])
        self.assertEqual(retried.args[1]["changes"][0]["at"], "1970-01-01 00:00")
        self.assertEqual(original.args[1]["changes"][0]["user"], "Use blue\u00a0ink for proofs")
        self.assertEqual(original.args[1]["changes"][1]["assistant"], "Completed blue\u202fink proofs")
        self.assertEqual(retried.args[1]["changes"][0]["user"], "Use blue ink for proofs")
        self.assertEqual(retried.args[1]["changes"][1]["assistant"], "Completed blue ink proofs")
        self.assertIn("Blue ink", self.context()[0]["text"])
        self.assertEqual(len(self.topics(query="Blue ink")[0]["sources"]), 2)

    def test_manual_unfiled_global_and_aggregate_management_roundtrip(self):
        self.update("save", "chat:unit:unfiled", title="theme", content="mint", threadId="t", branchId="b", messageId=1)
        self.assertEqual(self.context(scope="unfiled"), [])  # no privileged default injection
        view, = self.context(scope="unfiled", query="mint")
        self.assertEqual(view["id"], "chat:global")
        self.assertIn("mint", view["text"])
        self.run_now()
        self.model.assert_not_called()
        global_id = self.topics("chat:global", "mint")[0]["id"]
        self.update("mute", "chat:global", id=global_id)
        self.assertEqual(self.context(), [])
        self.assertTrue(self.chat("list", space="chat:unit:unfiled", query="")["items"][0]["muted"])
        self.update("unmute", "chat:global", id=global_id)
        self.assertIn("mint", self.context(query="mint")[0]["text"])
        self.update("save", "chat:global", id=global_id, content="sable")
        self.chat("move", threadId="t", scope="a")
        self.run_now()
        for space in ("chat:unit:a", "chat:global"):
            self.assertFalse(self.topics(space, "mint"))
            self.assertEqual(len(self.topics(space, "sable")), 1)
        older = time.time_ns() // 1_000_000 - 1
        self.update("forget", "chat:global", title="theme")
        for space in ("chat:unit:a", "chat:global"):
            self.assertFalse(self.topics(space, "sable"))
        self.ingest("theme=sable", at=older, messageId=2)
        self.ingest("copy=sable", at=older, messageId=3)
        self.assertEqual(self.store.run_due(older + 1, force=True), 0)
        self.assertEqual(self.context(), [])
        newer = time.time_ns() // 1_000_000 + 1
        self.ingest("theme=indigo", at=newer, messageId=4)
        self.assertEqual(self.store.run_due(newer, force=True), 0)
        for space in ("chat:unit:a", "chat:global"):
            topic, = self.topics(space, "indigo")
            self.assertEqual((topic["title"], topic["content"]), ("theme", "indigo"))
            self.assertFalse(self.topics(space, "sable"))

    def combined_print_topic(self):
        self.ingest("paper=white", thread="paper")
        self.ingest("ink=blue", thread="ink", scope="b")

        def combine(system, payload):
            if payload["space"] == "chat:global":
                return {"items": [dict(title="print", content="blue on white", refs=["1", "2"])]}
            return summarize(system, payload)

        self.model.side_effect = combine
        self.run_now()
        combined, = self.topics("chat:global")
        self.assertEqual({s["threadId"] for s in combined["sources"]}, {"paper", "ink"})
        return combined

    def test_synthesized_global_edit_does_not_overwrite_the_backing_topics(self):
        combined = self.combined_print_topic()
        spaces = ("chat:unit:a", "chat:unit:b")
        original = [self.topics(space) for space in spaces]
        self.assertEqual([r[0]["content"] for r in original], ["white", "blue"])
        self.assertEqual(self.update("save", "chat:global", id=combined["id"], content="仅作印刷参考"),
                         combined["sources"])
        self.store = DreamStore(self.path, self.model)
        manual, = self.topics("chat:global")
        self.assertEqual((manual["content"], manual["sources"]), ("仅作印刷参考", []))
        self.assertEqual([self.topics(space) for space in spaces], original)

    def test_mixed_projection_mute_and_forget_do_not_destroy_backing_units(self):
        expected = self.combined_print_topic()["sources"]
        for action, muted in (("mute", True), ("unmute", False)):
            self.assertEqual(self.update(action, "chat:global", title="print"), expected)
            self.assertIs(self.topics("chat:global")[0]["muted"], muted)
            self.assertEqual("blue on white" in self.context_text("blue on white"), not muted)
            for space in ("chat:unit:a", "chat:unit:b"):
                self.assertFalse(self.topics(space)[0]["muted"])
        self.assertEqual(self.update("forget", "chat:global", title="print"), expected)
        self.store = DreamStore(self.path, self.model)
        self.run_now()
        self.assertFalse(self.topics("chat:global"))
        self.assertEqual(self.topics("chat:unit:a")[0]["content"], "white")
        self.assertEqual(self.topics("chat:unit:b")[0]["content"], "blue")

    def test_editing_other_corrects_backing_unit_and_invalidates_all_derived(self):
        self.ingest("name=old", "ambient", "y")
        self.run_now()
        for scope in ("x", "z"):
            self.assertIn("old", self.context("ambient", scope)[0]["text"])
        self.update("save", "ambient:other:x", title="name", content="fixed")
        self.assertEqual(self.context(), [])
        for scope in ("x", "y", "z"):
            self.assertIn("fixed", self.context("ambient", scope)[0]["text"])
        self.run_now()
        self.assertIn("fixed", self.context()[0]["text"])
        self.update("mute", "ambient:global", title="name")
        self.assertEqual(self.context("ambient", "y"), [])
        self.assertEqual(self.context("ambient", "x"), [])
        self.update("unmute", "ambient:global", title="name")
        self.assertIn("fixed", self.context("ambient", "x")[0]["text"])
        self.update("forget", "ambient:other:x", title="name")
        self.assertFalse(self.context())
        self.assertFalse(self.context("ambient", "y"))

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

    def test_move_pending_and_multi_source_then_detach(self):
        self.ingest("brand=blue")
        self.ingest("brand=blue", thread="s")
        self.run_now()
        self.ingest("topic=wood")
        self.chat("move", threadId="t", scope="new")
        self.chat("move", threadId="t", scope="new")
        self.ingest("late=tape")
        self.run_now()
        a, = self.topics()
        self.assertEqual([s["threadId"] for s in a["sources"]], ["s"])
        # A topic supported by two threads is not safe to copy to the destination.
        moved = self.topics("chat:unit:new")
        self.assertEqual({r["title"] for r in moved}, {"topic", "late"})
        self.assertEqual([s["threadId"] for r in moved for s in r["sources"]], ["t", "t"])
        projected, = self.topics("chat:global", "blue")
        self.assertEqual(projected["sources"], a["sources"])
        self.ingest("pending=discard")
        self.chat("detach", threadId="t")
        self.ingest("late=discard")
        self.run_now()
        for space in ("chat:unit:new", "chat:global"):
            self.assertFalse(self.topics(space, "discard"))
            wood, = self.topics(space, "wood")
            self.assertEqual(wood["sources"], [])
        self.assertEqual([s["threadId"] for s in self.topics("chat:global", "blue")[0]["sources"]], ["s"])
        with self.assertRaises(KeyError):
            self.chat("move", threadId="t", scope="a")

    def test_mixed_topic_stays_independent_after_last_contributor_moves(self):
        for first in ("move", "detach"):
            with self.subTest(first=first):
                paper, ink = first + "-paper", first + "-ink"
                self.ingest("白纸", scope=first, thread=paper)
                self.ingest("蓝字", scope=first, thread=ink)
                mixed = dict(title="配色", content="白纸蓝字", refs=["1", "2"], quotes=["白纸", "蓝字"])
                self.model.side_effect = [{"items": [mixed]}, {"items": [], "ignored": ["1"]}]
                self.run_now()
                origin = "chat:unit:" + first
                self.assertEqual({s["threadId"] for s in self.topics(origin)[0]["sources"]}, {paper, ink})
                if first == "move":
                    self.chat("move", threadId=paper, scope=paper)
                else:
                    self.chat("detach", threadId=paper)
                self.assertEqual([s["threadId"] for s in self.topics(origin)[0]["sources"]], [ink])
                self.store = DreamStore(self.path, self.model)
                self.chat("move", threadId=ink, scope=ink)
                self.run_now()
                for destination in (paper, ink):
                    self.assertFalse(self.topics("chat:unit:" + destination))
                    self.assertNotIn("白纸", self.context_text("白纸", scope=destination))
                kept, = self.topics(origin)
                self.assertEqual((kept["content"], kept["sources"]), ("白纸蓝字", []))

    def test_generation_races_discard_stale_unit_and_rollup(self):
        self.ingest("brand=blue")
        self.run_now()
        self.ingest("brand=green")

        def edit_during_generation(system, payload):
            self.update("save", title="brand", content="corrected")
            return summarize(system, payload)

        self.model.side_effect = edit_during_generation
        self.assertEqual(self.store.run_due(DAY, force=True), 1)
        self.assertIn("corrected", self.context()[0]["text"])
        self.model.side_effect = lambda system, payload: (
            {"items": [], "ignored": ["1"]} if ":unit:" in payload["space"] else summarize(system, payload))
        self.run_now()
        for space in ("chat:unit:a", "chat:global"):
            self.assertEqual(len(self.topics(space, "corrected")), 1)
            self.assertFalse(self.topics(space, "green"))
        self.model.side_effect = summarize
        self.ingest("urgent=remove")

        def remove_during_generation(system, payload):
            if payload["space"] == "chat:global":
                self.update("forget", title="urgent")
            return summarize(system, payload)

        self.model.side_effect = remove_during_generation
        self.assertEqual(self.store.run_due(DAY, force=True), 1)
        self.model.side_effect = summarize
        self.run_now()
        self.assertNotIn("remove", self.context_text("remove"))

    def test_move_or_detach_during_pending_generation(self):
        self.ingest("one=moved")
        self.ingest("two=lost", thread="s")

        def reroute(system, payload):
            self.chat("move", threadId="t", scope="dest")
            self.chat("detach", threadId="s")
            return summarize(system, payload)

        self.model.side_effect = reroute
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertFalse(self.context())
        self.model.side_effect = summarize
        self.run_now()
        self.assertIn("moved", self.context(scope="dest")[-1]["text"])
        self.assertNotIn("lost", self.context_text("lost"))
        self.assertFalse(self.chat("list", space="chat:unit:a", query="")["items"])

    def test_old_values_replay_and_unchanged_days(self):
        self.ingest("district=north", at=10)
        self.run_now()
        self.ingest("district=south", at=50)
        self.run_now()
        before = self.context()
        self.assertNotIn("north", self.context_text("north"))
        for text, at in [("district=north", 80), ("district=east", 20), ("alias=north", 81),
                         ("district=south", 90), ("no useful facts", 99)]:
            self.ingest(text, at=at)
            self.run_now()
            self.assertEqual(self.context(), before)
        self.assertEqual(self.spaces_called().count("chat:global"), 2)

    def test_management_topic_count_lookup_and_error_boundaries(self):
        for i in range(10):
            self.update("save", title=f"test-{i}", content=f"note {i}")
        first = self.chat("list", space="chat:unit:a", query="TEST")
        self.assertEqual(set(first), {"items"})
        self.assertEqual(len({item["id"] for item in first["items"]}), 10)
        self.assertEqual({row["title"]: row["content"] for row in first["items"]},
                         {f"test-{i}": f"note {i}" for i in range(10)})
        for row in first["items"]:
            self.assertEqual(set(row), {"id", "title", "content", "kind", "updatedAt", "sources", "muted"})
            self.assertEqual(datetime.fromisoformat(row["updatedAt"]).tzinfo, timezone.utc)
        with self.assertRaises(ValueError):
            self.update("save", title="overflow", content="unexpected")
        self.assertEqual(self.topics(), first["items"])
        self.update("save", title="test-0", content="same topic")
        self.assertEqual(self.topics(query="TEST-0")[0]["content"], "same topic")
        self.run_now()
        for space in ("chat:unit:a", "chat:global"):
            self.assertEqual(len(self.topics(space, "test")), 10)
        self.assertEqual({s["id"] for s in self.chat("spaces")["spaces"]}, {"chat:global", "chat:unit:a"})
        for kwargs in ({"id": "missing"}, {"title": "absent"}):
            with self.assertRaises(KeyError):
                self.update("mute", **kwargs)
        for space in ("code:unit:x", "ambient:other:x", "chat:unit:", "code:global"):
            with self.assertRaises(ValueError):
                self.update("save", space, title="new", content="v")
        with self.assertRaises(ValueError):
            self.store.request("code", "spaces", {})
        with self.assertRaises(ValueError):
            validate("list", dict(space="chat:unit:a", query="", page=1))

    def test_manual_topic_destinations_only_accept_newer_evidence(self):
        spaces = ("chat:unit:a", "ambient:unit:a", "chat:global", "ambient:global")
        older = time.time_ns() // 1_000_000 - 1
        for space in spaces:
            self.update("save", space, title="theme", content="manual " + space)
        newer = time.time_ns() // 1_000_000 + 1
        for role in ("chat", "ambient"):
            self.ingest("theme=stale", role, at=older)
        self.assertEqual(self.store.run_due(newer, force=True), 0)
        for space in spaces:
            self.assertEqual(self.topics(space)[0]["content"], "manual " + space)
        self.assertCountEqual(self.spaces_called(), spaces)
        self.model.reset_mock()
        for role in ("chat", "ambient"):
            self.ingest("theme=updated " + role, role, at=newer)
        self.assertEqual(self.store.run_due(newer, force=True), 0)
        self.assertCountEqual(self.spaces_called(), spaces)
        for call in self.model.call_args_list:
            payload = call.args[1]
            space = payload["space"]
            previous, = payload["previous"]
            self.assertNotIn("manual", previous)
            self.assertEqual(previous["content"], "manual " + space)
            self.assertEqual(self.topics(space)[0]["content"], "updated " + space.split(":")[0])

    def test_other_timeout_and_error_still_serve_three_current_views(self):
        for role in ("chat", "code", "ambient"):
            title = "项目简介" if role == "code" else role
            self.ingest(title + "=known", role)
        self.ingest("peer=visible", "ambient", "b")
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

    def test_latest_reaffirmation_beats_late_conflict_without_republishing(self):
        self.ingest("brand=blue", at=10)
        self.run_now()
        before = self.context()
        self.ingest("brand=blue", at=100)
        self.run_now()
        self.ingest("brand=yellow", at=40)
        self.run_now()
        self.assertEqual(self.context(), before)
        self.assertEqual(self.spaces_called().count("chat:global"), 1)
        self.assertEqual(len(self.topics("chat:global", "blue")[0]["sources"]), 2)

    def test_same_topic_across_units_aggregates_all_witnesses(self):
        self.ingest("brand=blue", thread="a")
        self.ingest("brand=blue", thread="b", scope="b")
        self.run_now()
        brand, = self.topics("chat:global", "brand")
        self.assertEqual({r["threadId"] for r in brand["sources"]}, {"a", "b"})
        sources = self.update("forget", "chat:global", title="brand")
        self.assertEqual(sources, [dict(threadId="b", branchId="b", messageId=2, observedAt=2),
                                   dict(threadId="a", branchId="b", messageId=1, observedAt=1)])
        self.assertFalse(self.topics("chat:global"))
        for scope in ("a", "b"):
            item, = self.topics("chat:unit:" + scope, "blue")
            self.assertEqual([d["id"] for d in self.context(scope=scope, query="blue")], ["chat:unit:" + scope])
            self.assertEqual([s["threadId"] for s in item["sources"]], [scope])

    def test_multibatch_restart_retries_only_uncommitted_sources(self):
        turns = [f"近期目标=goal-{i}" for i in range(97)]
        for turn in turns:
            self.ingest(turn, "code")

        def interrupt(system, payload):
            if payload["changes"][0]["user"] == turns[32]:
                raise TimeoutError
            return summarize(system, payload)

        self.model.side_effect = interrupt
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual(self.topics("code:unit:a")[0]["content"], "goal-31")
        self.store = DreamStore(self.path, self.model)
        self.model.reset_mock()
        self.model.side_effect = summarize
        self.assertEqual(self.store.run_due(DAY), 0)
        batches = [call.args[1] for call in self.model.call_args_list]
        self.assertEqual([len(b["changes"]) for b in batches], [32, 32, 1])
        self.assertEqual([c["user"] for b in batches for c in b["changes"]], turns[32:])
        self.assertEqual([b["previous"][0]["content"] for b in batches], ["goal-31", "goal-63", "goal-95"])
        for role in ("chat", "code", "ambient"):
            current, = self.context(role)
            self.assertIn("goal-96", current["text"])
            self.assertNotIn("goal-95", current["text"])
        self.assertEqual(self.context("code", "other"), [])
        self.model.reset_mock()
        self.assertEqual(self.store.run_due(2 * DAY), 0)
        self.model.assert_not_called()

    def test_other_assistants_incremental_correction_and_forget(self):
        assistants = {"music": "piano", "travel": "coast", "news": "science"}
        for scope, text in assistants.items():
            self.ingest(f"{scope}={text}", "ambient", scope)
        self.assertEqual(self.store.run_due(DAY), 0)

        def check_views():
            global_view, = self.context()
            for scope, text in assistants.items():
                self.assertIn(text, global_view["text"])
                own, other = self.context("ambient", scope)
                self.assertIn(text, own["text"])
                self.assertNotIn(text, other["text"])
                for peer in assistants.keys() - {scope}:
                    self.assertIn(assistants[peer], other["text"])

        check_views()
        self.ingest("travel=mountains", "ambient", "travel", at=DAY + 1)
        self.assertEqual(self.store.run_due(2 * DAY), 0)
        assistants["travel"] = "mountains"
        self.store = DreamStore(self.path, self.model)
        check_views()
        self.assertEqual(self.spaces_called().count("ambient:other:travel"), 1)
        self.assertNotIn("coast", self.context_text("coast", "ambient", "music"))
        self.update("forget", "ambient:other:news", title="travel")
        del assistants["travel"]
        check_views()
        self.assertNotIn("mountains", self.context_text("mountains", "ambient", "music"))
        self.assertNotIn("mountains", self.context_text("mountains"))

    def test_character_limit_counts_muted_bodies_and_rejects_whole_write(self):
        for i in range(5):
            self.update("save", title=f"note-{i}", content="🌕" * 1200)
        self.update("mute", title="note-0")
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
        self.ingest("语言=请用中文")
        self.run_now()
        for role in ("chat", "ambient"):
            with self.subTest(role=role):
                core, = self.context(role, "other")
                self.assertEqual(core["text"], "【语言】请用中文")
                self.assertEqual(self.context(role, "other", query="翻译：酒店"), [core])
                selected, = self.context(role, "other", query="Which hotel should we book?")
                self.assertEqual(set(selected), {"id", "version", "text"})
                self.assertEqual(selected["id"], "chat:global")
                self.assertEqual(selected["text"], core["text"] + "\n【差旅】出差住公司指定的宾馆")
                self.assertNotEqual(selected["version"], core["version"])
        self.assertEqual(self.context("code", query="酒店"), [])
        self.assertEqual(len(self.topics("chat:global", "家庭")), 1)

    def test_reopen_older_sources_preserves_links_on_ingest_and_move(self):
        self.ingest("brand=azure")
        self.run_now()
        with self.store._db(write=True) as db:
            self.assertNotIn("speaker", {r[1] for r in db.execute("PRAGMA table_info(sources)")})
            db.execute("ALTER TABLE sources ADD COLUMN speaker TEXT NOT NULL DEFAULT ''")
            db.execute("UPDATE sources SET speaker='user'")
        self.store = DreamStore(self.path, self.model)
        self.ingest("paper=ivory")
        self.run_now()
        self.chat("move", threadId="t", scope="other")
        self.run_now()
        for space in ("chat:unit:other", "chat:global"):
            items = self.topics(space)
            self.assertEqual({r["title"]: [s["messageId"] for s in r["sources"]] for r in items},
                             {"brand": [1], "paper": [2]})

    def test_unselected_global_topic_is_managed_and_recalled_until_forgotten(self):
        self.ingest("old=needle")
        self.model.side_effect = [{"items": [dict(title="old", content="needle", refs=["1"], quotes=["needle"])]},
                                  {"items": [dict(title="old", content="needle", refs=["1"])]}]
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual(self.context(scope="unfiled"), [])
        self.assertIn("needle", self.context(scope="unfiled", query="needle")[0]["text"])
        self.assertEqual(self.context(scope="unfiled", query="family health"), [])
        for space in ("chat:unit:a", "chat:global"):
            topic, = self.topics(space, "needle")
            self.assertEqual(topic["content"], "needle")
        self.update("forget", title="old")
        self.store = DreamStore(self.path, self.model)
        for scope in ("a", "unfiled"):
            self.assertEqual(self.context(scope=scope, query="needle"), [])
        for space in ("chat:unit:a", "chat:global"):
            self.assertFalse(self.topics(space, "needle"))

    def test_pending_batch_deleted_only_on_success_with_no_newer_ingest_loss(self):
        self.ingest("x=" + "a" * 11998, "code", assistant="b" * 12000)
        self.ingest("近期目标=two", "code")

        def append_once(system, payload):
            self.ingest("项目简介=three", "code")
            self.model.side_effect = RuntimeError()
            return {"items": [], "events": [], "ignored": [row["ref"] for row in payload["changes"]]}

        self.model.side_effect = append_once
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual([c["user"] for c in self.model.call_args.args[1]["changes"]], ["近期目标=two"])
        self.model.side_effect = summarize
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual([c["user"] for c in self.model.call_args.args[1]["changes"]], ["近期目标=two", "项目简介=three"])
        self.assertEqual({t["content"] for t in self.topics("code:unit:a")}, {"two", "three"})

    def test_code_management_edits_existing_topics_and_never_exposes_navigation(self):
        now = int(time.time() * 1000)
        self.ingest("项目简介=版面编辑器", "code", at=now - 3)
        self.ingest("近期目标=支持排版", "code", at=now - 2)
        self.ingest("目录导航=src/layout.py", "code", at=now - 1, assistant="已新增批量导出。")

        def with_event(system, payload):
            result = summarize(system, payload)
            result["events"] = [dict(ref="3", quote="已新增批量导出。", kind="feature", aspect="GUI", title="批量导出")]
            return result

        self.model.side_effect = with_event
        self.assertEqual(self.store.run_due(now, force=True), 0)
        unit = "code:unit:a"
        self.assertEqual({s["id"] for s in self.chat("spaces")["spaces"]}, {unit})
        self.assertEqual({t["title"]: t["kind"] for t in self.topics(unit)},
                         {"项目简介": "overview", "近期目标": "goals", "目录导航": "structure", "近期时间线": "timeline"})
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
        self.update("mute", unit, title="近期时间线")
        self.assertNotIn("批量导出", self.context_text("批量导出"))
        self.update("unmute", unit, title="近期时间线")
        self.assertIn("批量导出", self.context_text("批量导出"))
        self.update("forget", unit, title="近期时间线")
        self.assertNotIn("批量导出", self.context_text("批量导出"))
        self.assertEqual(self.spaces_called(), [unit])

    def test_failure_blocks_only_the_affected_global(self):
        self.ingest("x=ok")
        self.ingest("x=broken", scope="b")
        self.ingest("项目简介=ready", "code")
        self.ingest("news=daily", "ambient")

        def partial(system, payload):
            if payload["space"] == "chat:unit:b":
                raise RuntimeError()
            return summarize(system, payload)

        self.model.side_effect = partial
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual([r["id"] for r in self.context()], ["code:global", "ambient:global", "chat:unit:a"])
        self.model.side_effect = summarize
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual(self.spaces_called()[-2:], ["chat:unit:b", "chat:global"])
        self.assertEqual(len(self.model.call_args.args[1]["changes"]), 2)

    def test_chat_manual_receipt_survives_forget_and_restart_without_swallowing_other_messages(self):
        self.update("save", title="brand", content="mint", threadId="t", branchId="b", messageId=0)
        self.update("forget", title="brand")
        self.store = DreamStore(self.path, self.model)
        self.ingest("alias=stale", messageId=0)
        self.ingest("other=branch", branchId="fork", messageId=0)
        self.ingest("else=thread", thread="s", messageId=0)
        self.ingest("项目简介=separate", role="code", messageId=0)
        self.run_now()
        self.assertNotIn("stale", self.context_text("stale"))
        for expected in ("branch", "thread", "separate"):
            self.assertIn(expected, self.context_text(expected))

    def test_claiming_pending_chat_source_invalidates_inflight_generation_even_across_scopes(self):
        self.ingest("other=stale", scope="old")

        def save_while_generating(system, payload):
            self.update("save", title="brand", content="current", threadId="t", branchId="b", messageId=1)
            return summarize(system, payload)

        self.model.side_effect = save_while_generating
        self.assertEqual(self.store.run_due(DAY), 1)
        self.model.side_effect = summarize
        self.run_now()
        self.assertNotIn("stale", self.context_text("stale", scope="old"))
        for space in ("chat:unit:a", "chat:global"):
            self.assertEqual(len(self.topics(space, "current")), 1)

    def test_failed_manual_write_does_not_claim_pending_message(self):
        self.ingest("topic=usable")
        with self.assertRaises(ValueError):
            self.update("save", title="topic", content="x" * 1201, threadId="t", branchId="b", messageId=1)
        self.assertFalse(self.topics())
        self.run_now()
        local, = self.topics()
        self.assertEqual(local["content"], "usable")
        self.assertEqual([s["messageId"] for s in local["sources"]], [1])

    def test_update_returns_pre_mutation_sources_without_the_new_message(self):
        link = dict(threadId="t", branchId="b", messageId=0)
        self.assertEqual(self.update("save", title="tone", content="soft", **link), [])
        initial = self.topics(query="soft")[0]["sources"]
        self.assertEqual(len(initial), 1)
        self.assertEqual(self.update("save", title="tone", content="warm", threadId="s", branchId="b", messageId=1),
                         initial)
        current = self.topics(query="warm")[0]["sources"]
        self.assertEqual([r["threadId"] for r in current], ["s"])
        with self.store._db() as db:
            self.assertEqual([tuple(r) for r in db.execute("SELECT thread,active FROM sources ORDER BY at")],
                             [("t", 0), ("s", 1)])
        self.assertEqual(self.update("mute", title="tone"), current)
        self.assertEqual(self.update("unmute", title="tone"), current)
        self.chat("detach", threadId="s")
        self.assertEqual(self.topics(query="warm")[0]["sources"], [])
        self.assertEqual(self.update("forget", title="tone"), [])
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM sources").fetchone()[0], 0)

    def test_ignored_correction_withdraws_stale_publication_but_keeps_local_change(self):
        self.ingest("paper=blue")
        self.run_now()
        self.assertIn("blue", self.context(scope="unfiled")[0]["text"])
        self.model.side_effect = lambda system, data: (
            summarize(system, data) if ":unit:" in data["space"] else {"items": [], "ignored": ["1"]})
        self.ingest("paper=amber")
        self.run_now()
        self.assertFalse(self.context(scope="unfiled"))
        self.assertNotIn("blue", self.context_text("blue"))
        local, = self.context(query="amber")
        self.assertEqual((local["id"], local["text"]), ("chat:unit:a", "【paper】amber"))

    def test_context_deduplicates_identical_titles_and_bodies_but_management_keeps_both_topics(self):
        self.ingest("ink=KeepBlue")
        self.run_now()
        self.update("save", title="ink", content="KeepGray")
        self.run_now()
        for role in ("chat", "ambient"):
            view, = self.context(role)
            self.assertIn("ink", view["text"])
            self.assertIn("KeepGray", view["text"])
            self.assertNotIn("KeepBlue", view["text"])
        for space in ("chat:unit:a", "chat:global"):
            article, = self.topics(space, "ink")
            self.assertEqual(article["content"], "KeepGray")
