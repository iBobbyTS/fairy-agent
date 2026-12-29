import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import closing
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock, patch

from dreams import DAY, DreamStore


def select(system, payload):
    """Deterministic model: unit fixture strings are key=value; rollups copy verbatim."""
    items = {}
    for row in payload["changes"]:
        if "user" in row:
            key, _, text = (row["user"] or row["assistant"]).partition("=")
            if not text:
                continue
        else:
            key, text = row["key"], row["text"]
        if key not in items or items[key]["text"] != text:
            items[key] = {"key": key, "text": text, "refs": []}
        items[key]["refs"].append(row["ref"])
    result = {"items": list(items.values())}
    if ":unit:" in payload["space"]:
        used = {ref for item in items.values() for ref in item["refs"]}
        result["ignored"] = [r["ref"] for r in payload["changes"] if r["ref"] not in used]
    return result


class DreamStoreTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(time.tzset)
        self.enterContext(patch.dict(os.environ, TZ="UTC0"))
        time.tzset()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "dream.sqlite"
        self.model = Mock(side_effect=select)
        self.store = DreamStore(self.path, self.model)
        self.seq = 0

    def chat(self, operation, **data):
        return self.store.request("chat", operation, data)

    def ingest(self, user, role="chat", scope="a", thread="t", **kwargs):
        self.seq += 1
        data = dict(scope=scope, user=user, assistant="", threadId=thread, eventId=str(self.seq),
                    branchId="b", messageId=self.seq, at=self.seq) | kwargs
        self.assertEqual(self.store.request(role, "ingest", data), {"ok": True})

    def context(self, role="chat", scope="a"):
        return self.store.request(role, "context", {"scope": scope})["dreams"]

    def search(self, query, role="chat", scope="a"):
        return self.store.request(role, "search", dict(scope=scope, query=query))["items"]

    def update(self, action, space="chat:unit:a", **data):
        result = self.chat("update", space=space, action=action, **data)
        self.assertIs(result["ok"], True)
        self.assertIsInstance(result["sources"], list)
        return result["sources"]

    def run_now(self):
        self.assertEqual(self.store.run_due(DAY, force=True), 0)

    def spaces_called(self):
        return [c.args[1]["space"] for c in self.model.call_args_list]

    def test_legacy_utc_cutoff_migrates_once_before_western_midnight(self):
        os.environ["TZ"] = "EST5"
        self.ingest("first=alpha", at=DAY - 1)
        self.ingest("late=beta", at=DAY + 1)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("PRAGMA user_version=0")
            db.execute("UPDATE spaces SET day=1")  # Old UTC cutoff at DAY.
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
                self.update("save", key="manual", text=f"changed {hours}")
                self.model.reset_mock()
                self.assertEqual(self.store.run_due(following - 1), 0)
                self.model.assert_not_called()
                self.assertEqual(self.store.run_due(following), 0)
                self.assertEqual(self.spaces_called(), ["chat:unit:a", "chat:global"])
                self.assertEqual([r["at"] for r in self.model.call_args_list[0].args[1]["changes"]],
                                 [midnight - 2, midnight])
                self.assertIsNone(self.store.next_due_ms())

    def test_far_future_pending_timestamp_cannot_break_deadline_calculation(self):
        os.environ["TZ"] = "CST-8"
        self.ingest("future=later", at=253402300799998)
        self.assertGreater(self.store.next_due_ms(), 253402300799998)

    def test_utc_day_retry_and_restart_receipts(self):
        self.ingest("first=alpha", "code", at=DAY - 1)
        self.ingest("second=beta", "code", at=DAY)
        self.ingest("forged=oops", "code", eventId="1")
        self.assertEqual(self.store.run_due(DAY - 1), 0)
        self.model.assert_not_called()
        self.model.side_effect = RuntimeError()
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual(self.context("code"), [])
        self.model.side_effect = select
        self.store = DreamStore(self.path, self.model)
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual(self.context("code")[0]["text"], "alpha")
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT user FROM pending").fetchall(), [("second=beta",)])
        self.ingest("replay=oops", "code", eventId="1")
        self.ingest("late=offline", "code", at=1)
        self.store.run_due(DAY + 1)
        self.assertEqual(self.model.call_count, 3)
        self.store.run_due(DAY * 2)
        self.assertEqual(self.context("code")[0]["text"], "beta\nalpha\noffline")
        self.assertEqual(self.model.call_args_list[3].args[1]["previous"], [{"key": "first", "text": "alpha"}])
        self.run_now()
        self.assertEqual(self.model.call_count, 5)

    def test_distinct_units_before_globals_visibility_and_lineage(self):
        for role, scope, name in [("code", "p", "project"), ("chat", "unfiled", "loose"),
                                  ("chat", "a", "family"), ("ambient", "x", "news")]:
            self.ingest(f"{name}=sample-{name}", role, scope, eventId=scope)
        self.ingest("duplicate=bad", messageId=3)
        self.run_now()
        self.assertEqual(self.spaces_called(), ["ambient:unit:x", "chat:unit:a", "chat:unit:unfiled",
                                                "code:unit:p", "ambient:global", "chat:global", "code:global"])
        for call in self.model.call_args_list:
            payload = call.args[1]
            self.assertNotIn("bad", str(payload))
            if payload["space"] == "chat:global":
                self.assertEqual([r["key"] for r in payload["changes"]], ["loose", "family"])
        self.assertEqual([d["id"] for d in self.context()],
                         ["code:global", "ambient:global", "chat:global", "chat:unit:a"])
        self.assertEqual(len(self.context(scope="unfiled")), 3)
        self.assertEqual([d["id"] for d in self.context("code", "p")], ["code:unit:p"])
        self.assertEqual(self.search("sample", "code", "q"), [])
        self.assertEqual(self.search("family", "code", "p"), [])
        self.assertEqual(self.search("project")[0]["sources"], [])
        links = [{"threadId": "t", "branchId": "b", "messageId": 3, "observedAt": 3}]
        self.assertEqual([r["sources"] for r in self.search("FAMILY")], [links, links])
        self.assertEqual(self.chat("list", space="chat:global", page=1, query="family")["items"][0]["sources"], links)
        self.assertEqual([d["id"] for d in self.context("ambient", "x")],
                         ["chat:global", "code:global", "ambient:unit:x"])

    def test_ambient_other_lazy_excludes_self_and_does_not_export_sources(self):
        self.ingest("own=local", "ambient", "x")
        self.ingest("peer=remote", "ambient", "y")
        self.run_now()
        self.assertEqual(self.search("remote", "ambient", "x"), [])
        self.assertNotIn("ambient:other:x", self.spaces_called())
        own, other = self.context("ambient", "x")
        self.assertEqual(other["text"], "remote")
        self.assertEqual(own["text"], "local")
        self.assertEqual(self.model.call_args.args[1]["changes"],
                         [{"ref": "1", "key": "peer", "text": "remote", "at": 2, "topic": "", "kind": "state"}])
        remote = self.search("remote", "ambient", "x")[0]
        self.assertEqual((remote["space"], remote["sources"]), ("ambient:other:x", []))
        self.ingest("own=revised", "ambient", "x")
        self.run_now()
        self.assertEqual(self.context("ambient", "x")[1], other)
        self.assertEqual(self.spaces_called().count("ambient:other:x"), 1)
        self.ingest("peer=corrected", "ambient", "y")
        self.run_now()
        self.assertIsNone(self.store.next_due_ms())  # Only an on-demand projection remains dirty.
        self.assertEqual(self.search("remote", "ambient", "x"), [])
        self.assertEqual(self.spaces_called().count("ambient:other:x"), 1)
        newer = self.context("ambient", "x")[1]
        self.assertGreater(newer["version"], other["version"])
        self.assertEqual(newer["text"], "corrected")
        self.update("forget", "ambient:unit:y", key="peer")
        self.assertEqual(len(self.context("ambient", "x")), 1)
        self.assertFalse(self.search("corrected"))

    def test_other_single_flight_and_inflight_forget(self):
        self.ingest("peer=remote", "ambient", "y")
        self.run_now()
        entered, release = threading.Event(), threading.Event()

        def paused(system, payload):
            entered.set()
            release.wait(5)
            return select(system, payload)

        self.model.side_effect = paused
        views = []
        worker = threading.Thread(target=lambda: views.append(self.context("ambient", "x")))
        worker.start()
        try:
            self.assertTrue(entered.wait(5))
            self.assertEqual(self.context("ambient", "x"), [])
            self.assertEqual(self.spaces_called().count("ambient:other:x"), 1)
            self.update("forget", "ambient:unit:y", key="peer")
        finally:
            release.set()
            worker.join(5)
        self.assertEqual(views, [[]])
        self.assertEqual(self.context("ambient", "x"), [])

    def test_bad_model_is_atomic_and_rollup_must_be_supported(self):
        self.ingest("brand=Blue")
        valid = {"key": "brand", "text": "Blue", "refs": ["1"]}
        for invalid in ({}, {"items": "oops"}, {"items": [valid, valid]},
                        {"items": [valid, dict(valid, key="x", refs=["other"])]},
                        {"items": [dict(valid, text="Red")]}, {"items": [dict(valid, quotes=["Red"])]},
                        {"items": [dict(valid, refs=[])]}, {"items": [dict(valid, delete=True)]}):
            self.model.side_effect = [invalid]
            self.assertEqual(self.store.run_due(DAY), 1)
            self.assertEqual(self.context(), [])
        self.model.side_effect = [{"items": [valid]}, {"items": [dict(valid, text="Red")]}]
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual([d["id"] for d in self.context()], ["chat:unit:a"])
        self.model.side_effect = select
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual(len(self.search("Blue")), 2)
        self.assertEqual(self.spaces_called()[-2:], ["chat:global", "chat:global"])

    def test_short_synthesis_retains_multiple_sources_without_exporting_raw_inputs(self):
        self.ingest("", assistant="选项一白色，选项二红色")
        self.ingest("第二个")
        self.model.side_effect = [{"items": [dict(key="颜色", text="选择红色", refs=["1", "2"],
                                                     quotes=["选项二红色", "第二个"])]}, {"items": []}]
        self.run_now()
        self.assertEqual(len(self.search("红色")[0]["sources"]), 2)
        self.assertNotIn("选项一", json.dumps(self.model.call_args.args[1], ensure_ascii=False))
        self.assertNotIn("第二个", str(self.context()))

    def test_retry_quotes_once_without_relaxing_evidence(self):
        self.ingest("偏爱纯色")
        item = dict(key="风格", text="喜欢纯色", refs=["1"])
        self.model.side_effect = [{"items": [item]}, {"items": [dict(item, quotes=["错误原文"])]}]
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertFalse(self.context())
        self.assertEqual(self.model.call_count, 2)
        self.assertIn('"quotes":[', self.model.call_args_list[0].args[0])
        self.assertIn("上次缺少有效证据", self.model.call_args.args[0])
        self.model.side_effect = [{"items": [item]}, {"items": [dict(item, quotes=["偏爱纯色"])]}, {"items": []}]
        self.run_now()
        self.assertEqual(self.context()[0]["text"], "喜欢纯色")

    def test_retry_projects_nonbreaking_spaces_only_and_keeps_sources(self):
        self.ingest("Use blue\u00a0ink for proofs")
        self.ingest("", assistant="Completed blue\u202fink proofs")
        item = dict(key="proofs", text="Blue ink", refs=["1", "2"], quotes=["blue ink", "blue ink"])
        for unsupported in ("blue\nink", "blue  ink", "Blue ink", "blueink", "black ink"):
            invalid = dict(item, quotes=["blue ink", unsupported])
            self.model.side_effect = [{"items": [item]}, {"items": [invalid]}]
            self.assertEqual(self.store.run_due(DAY), 1)
            self.assertFalse(self.context())
        self.model.side_effect = [{"items": [item]}, {"items": [item]}, {"items": []}]
        self.assertEqual(self.store.run_due(DAY), 0)
        original, retried, _ = self.model.call_args_list[-3:]
        self.assertEqual(original.args[1]["changes"][0]["user"], "Use blue\u00a0ink for proofs")
        self.assertEqual(original.args[1]["changes"][1]["assistant"], "Completed blue\u202fink proofs")
        self.assertEqual(retried.args[1]["changes"][0]["user"], "Use blue ink for proofs")
        self.assertEqual(retried.args[1]["changes"][1]["assistant"], "Completed blue ink proofs")
        self.assertEqual(self.context()[0]["text"], "Blue ink")
        self.assertEqual(len(self.search("Blue ink")[0]["sources"]), 2)

    def test_manual_unfiled_global_and_aggregate_management_roundtrip(self):
        self.update("save", "chat:unit:unfiled", key="theme", text="mint", threadId="t", branchId="b", messageId=1)
        view, = self.context(scope="unfiled")
        self.assertEqual((view["id"], view["text"]), ("chat:global", "mint"))
        self.run_now()
        self.model.assert_not_called()
        global_id = self.search("mint")[0]["id"]
        self.update("mute", "chat:global", id=global_id)
        self.assertEqual(self.context(), [])
        self.assertTrue(self.chat("list", space="chat:unit:unfiled", page=1, query="")["items"][0]["muted"])
        self.update("unmute", "chat:global", id=global_id)
        self.assertGreater(self.context()[0]["version"], view["version"])
        self.update("save", "chat:global", id=global_id, text="sable")
        self.chat("move", threadId="t", scope="a")
        self.run_now()
        self.assertFalse(self.search("mint"))
        self.assertEqual(len(self.search("sable")), 2)
        self.update("forget", "chat:global", key="theme")
        self.assertFalse(self.search("sable"))
        self.ingest("theme=sable")
        self.ingest("copy=sable")
        self.run_now()
        self.assertEqual(self.context(), [])

    def test_editing_other_corrects_backing_unit_and_invalidates_all_derived(self):
        self.ingest("name=old", "ambient", "y")
        self.run_now()
        for scope in ("x", "z"):
            self.assertEqual(self.context("ambient", scope)[0]["text"], "old")
        self.update("save", "ambient:other:x", key="name", text="fixed")
        self.assertEqual(self.context(), [])
        for scope in ("x", "y", "z"):
            self.assertEqual(self.context("ambient", scope)[0]["text"], "fixed")
        self.run_now()
        self.assertEqual(self.context()[0]["text"], "fixed")
        self.update("mute", "ambient:global", key="name")
        self.assertEqual(self.context("ambient", "y"), [])
        self.assertEqual(self.context("ambient", "x"), [])
        self.update("unmute", "ambient:global", key="name")
        self.assertEqual(self.context("ambient", "x")[0]["text"], "fixed")
        self.update("forget", "ambient:other:x", key="name")
        self.assertFalse(self.context())
        self.assertFalse(self.context("ambient", "y"))

    def test_pending_deadline_tracks_detach_without_duplicate_or_rollback_notifications(self):
        self.ingest("future=later", at=5 * DAY)
        self.ingest("earlier=first", thread="second", at=DAY + 1)
        self.assertEqual(self.store.next_due_ms(), 2 * DAY)
        self.store.schedule_changed.clear()
        self.ingest("duplicate=ignored", eventId="1", at=1)
        with self.assertRaises(KeyError):
            self.update("forget", key="missing")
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
        a, = self.chat("list", space="chat:unit:a", query="", page=1)["items"]
        self.assertEqual([s["threadId"] for s in a["sources"]], ["s"])
        self.assertEqual(len(self.chat("list", space="chat:unit:new", query="", page=1)["items"]), 3)
        self.assertEqual({r["threadId"] for r in self.search("blue")[0]["sources"]}, {"s", "t"})
        self.ingest("pending=discard")
        self.chat("detach", threadId="t")
        self.ingest("late=discard")
        self.run_now()
        self.assertFalse(self.search("discard", scope="new"))
        self.assertEqual([s["threadId"] for s in self.search("blue")[0]["sources"]], ["s"])
        self.assertEqual([r["sources"] for r in self.search("wood", scope="new")], [[], []])
        with self.assertRaises(KeyError):
            self.chat("move", threadId="t", scope="a")

    def test_generation_races_discard_stale_unit_and_rollup(self):
        self.ingest("brand=blue")
        self.run_now()
        self.ingest("brand=green")

        def edit_during_generation(system, payload):
            self.update("save", key="brand", text="corrected")
            return select(system, payload)

        self.model.side_effect = edit_during_generation
        self.assertEqual(self.store.run_due(DAY, force=True), 1)
        self.assertEqual(self.context()[0]["text"], "corrected")
        self.model.side_effect = select
        self.run_now()
        self.assertEqual(len(self.search("corrected")), 2)
        self.assertFalse(self.search("green"))
        self.ingest("urgent=remove")

        def remove_during_generation(system, payload):
            if payload["space"] == "chat:global":
                self.update("forget", key="urgent")
            return select(system, payload)

        self.model.side_effect = remove_during_generation
        self.assertEqual(self.store.run_due(DAY, force=True), 1)
        self.run_now()
        self.assertFalse(self.search("remove"))

    def test_move_or_detach_during_pending_generation(self):
        self.ingest("one=moved")
        self.ingest("two=lost", thread="s")

        def reroute(system, payload):
            self.chat("move", threadId="t", scope="dest")
            self.chat("detach", threadId="s")
            return select(system, payload)

        self.model.side_effect = reroute
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertFalse(self.context())
        self.model.side_effect = select
        self.run_now()
        self.assertEqual(self.context(scope="dest")[-1]["text"], "moved")
        self.assertFalse(self.search("lost"))
        self.assertFalse(self.chat("list", space="chat:unit:a", page=1, query="")["items"])

    def test_old_values_replay_and_unchanged_days(self):
        self.ingest("district=north", at=10)
        self.run_now()
        self.ingest("district=south", at=50)
        self.run_now()
        before = self.context()
        self.assertFalse(self.search("north"))
        for text, at in [("district=north", 80), ("district=east", 20), ("alias=north", 81),
                         ("district=south", 90), ("no useful facts", 99)]:
            self.ingest(text, at=at)
            self.run_now()
            self.assertEqual(self.context(), before)
        self.assertEqual(self.spaces_called().count("chat:global"), 2)

    def test_management_pagination_errors_and_context_budgets(self):
        for i in range(23):
            self.update("save", key=f"test-{i}", text="z" * 400)
        self.run_now()
        first = self.chat("list", space="chat:unit:a", query="TEST", page=1)
        second = self.chat("list", space="chat:unit:a", query="TEST", page=first["next"])
        self.assertEqual((len(first["items"]), len(second["items"]), second["next"]), (15, 8, None))
        self.assertEqual(len({item["id"] for item in first["items"] + second["items"]}), 23)
        self.assertIsNotNone(datetime.fromisoformat(first["items"][0]["timestamp"]).tzinfo)
        self.assertEqual(len(self.search("test")), 20)
        self.assertEqual({s["id"] for s in self.chat("spaces")["spaces"]}, {"chat:global", "chat:unit:a"})
        for dream, limit in zip(self.context(), [1400, 3000], strict=True):
            self.assertLessEqual(len(dream["text"]), limit)
            self.assertTrue(all(line.endswith("z" * 400) for line in dream["text"].splitlines()))
        self.ingest("next=x")
        self.run_now()
        self.assertLessEqual(sum(len(row["text"]) for row in self.model.call_args.args[1]["previous"]), 8000)
        for kwargs in ({"id": "missing"}, {"key": "absent"}):
            with self.assertRaises(KeyError):
                self.update("mute", **kwargs)
        for space in ("code:unit:x", "ambient:other:x", "chat:unit:", "chat:global"):
            with self.assertRaises(ValueError):
                self.update("save", space, key="new", text="v")
        with self.assertRaises(ValueError):
            self.store.request("code", "spaces", {})
        with self.assertRaises(ValueError):
            self.chat("list", space="chat:unit:a", query="", page=0)

    def test_other_timeout_and_error_still_serve_three_current_views(self):
        for role in ("chat", "code", "ambient"):
            self.ingest(role + "=known", role)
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
            return select(system, payload)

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
        self.assertEqual(self.context("ambient")[-1]["text"], "visible")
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
        self.assertEqual(len(self.search("blue")[0]["sources"]), 2)

    def test_same_fact_across_units_aggregates_all_witnesses(self):
        self.ingest("brand=blue", thread="a")
        self.ingest("brand=blue", thread="b", scope="b")
        self.run_now()
        self.assertEqual({r["threadId"] for r in self.search("brand")[0]["sources"]}, {"a", "b"})
        sources = self.update("forget", "chat:global", key="brand")
        self.assertEqual(sources, [dict(threadId="b", branchId="b", messageId=2, observedAt=2),
                                   dict(threadId="a", branchId="b", messageId=1, observedAt=1)])
        self.assertEqual(self.context(), [])
        self.assertEqual(self.context(scope="b"), [])

    def test_multibatch_restart_retries_only_uncommitted_sources(self):
        for i in range(97):
            self.ingest(f"item-{i}=value-{i}", "code")

        def interrupt(system, payload):
            if payload["changes"][0]["user"] == "item-32=value-32":
                raise TimeoutError
            return select(system, payload)

        self.model.side_effect = interrupt
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual(self.context(), [])
        self.assertEqual(self.context("code")[0]["text"].splitlines(),
                         [f"value-{i}" for i in reversed(range(32))])

        self.store = DreamStore(self.path, self.model)
        self.model.reset_mock()
        self.model.side_effect = select
        self.assertEqual(self.store.run_due(DAY), 0)
        batches = [call.args[1] for call in self.model.call_args_list]
        self.assertEqual([len(b["changes"]) for b in batches], [32, 32, 1, 32, 32, 32, 1])
        self.assertEqual([c["user"] for b in batches[:3] for c in b["changes"]],
                         [f"item-{i}=value-{i}" for i in range(32, 97)])
        expected = [f"value-{i}" for i in reversed(range(97))]
        self.assertEqual(self.context("code")[0]["text"].splitlines(), expected)
        self.assertEqual(self.context()[0]["text"].splitlines(), expected)
        self.assertEqual(self.context("code", "other"), [])
        self.model.reset_mock()
        self.assertEqual(self.store.run_due(2 * DAY), 0)
        self.model.assert_not_called()

    def test_other_assistants_multibatch_correction_and_forget(self):
        assistants = ("music", "travel", "news")
        facts = {s: {f"{s}-{i}" for i in range(17)} for s in assistants}
        for scope in assistants:
            for text in sorted(facts[scope]):
                self.ingest(f"{text}={text}", "ambient", scope)
        self.assertEqual(self.store.run_due(DAY), 0)

        def check_views():
            all_facts = set().union(*facts.values())
            self.assertCountEqual(self.context()[0]["text"].splitlines(), all_facts)
            for scope in assistants:
                own, other = self.context("ambient", scope)
                self.assertCountEqual(own["text"].splitlines(), facts[scope])
                self.assertCountEqual(other["text"].splitlines(), all_facts - facts[scope])

        check_views()
        for scope in assistants:
            self.assertEqual(self.spaces_called().count(f"ambient:other:{scope}"), 2)
        self.ingest("travel-16=corrected", "ambient", "travel", at=DAY + 1)
        self.assertEqual(self.store.run_due(2 * DAY), 0)
        facts["travel"].remove("travel-16")
        facts["travel"].add("corrected")
        self.store = DreamStore(self.path, self.model)
        check_views()
        self.update("forget", "ambient:other:news", key="travel-16")
        facts["travel"].remove("corrected")
        check_views()
        self.assertFalse(self.search("corrected", "ambient", "music"))

    def test_over_budget_fact_is_searchable_until_forgotten(self):
        self.ingest("old=needle")
        for i in range(40):
            self.ingest(f"topic-{i}=" + str(i).zfill(2) + "字" * 97)
        self.assertEqual(self.store.run_due(DAY), 0)
        global_view, unit = self.context()
        for dream, count in ((global_view, 14), (unit, 30)):
            self.assertEqual(dream["text"].splitlines(),
                             [f"{i:02d}" + "字" * 97 for i in reversed(range(40 - count, 40))])
        self.assertCountEqual([item["space"] for item in self.search("needle")],
                              ["chat:global", "chat:unit:a"])
        self.update("forget", key="old")
        self.store = DreamStore(self.path, self.model)
        self.assertEqual(self.search("needle"), [])
        self.assertEqual(self.search("needle", scope="unfiled"), [])

    def test_pending_batch_deleted_only_on_success_with_no_newer_ingest_loss(self):
        self.ingest("x=" + "a" * 11998, "code", assistant="b" * 12000)
        self.ingest("topic=two", "code")

        def append_once(system, payload):
            self.ingest("extra=three", "code")
            self.model.side_effect = RuntimeError()
            return {"items": [], "ignored": [row["ref"] for row in payload["changes"]]}

        self.model.side_effect = append_once
        self.assertEqual(self.store.run_due(DAY), 1)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT user FROM pending ORDER BY id").fetchall(),
                             [("topic=two",), ("extra=three",)])
        self.model.side_effect = select
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual(self.context("code")[0]["text"], "three\ntwo")

    def test_sibling_cannot_republish_superseded_value_across_roles(self):
        self.ingest("office=west", "code", "project")
        self.run_now()
        self.update("save", "code:unit:project", key="office", text="east")
        self.assertFalse(self.context())
        self.run_now()
        self.ingest("office=west", "code", "sibling", at=2500000000000)
        self.run_now()
        self.assertEqual(self.context()[0]["text"], "east")
        self.assertEqual(self.context("code", "sibling")[0]["text"], "west")
        self.assertFalse(self.search("west", "ambient"))

    def test_failure_blocks_only_the_affected_global(self):
        self.ingest("x=ok")
        self.ingest("x=broken", scope="b")
        self.ingest("p=ready", "code")

        def partial(system, payload):
            if payload["space"] == "chat:unit:b":
                raise RuntimeError()
            return select(system, payload)

        self.model.side_effect = partial
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual([r["id"] for r in self.context()], ["code:global", "chat:unit:a"])
        self.model.side_effect = select
        self.assertEqual(self.store.run_due(DAY), 0)
        self.assertEqual(self.spaces_called()[-2:], ["chat:unit:b", "chat:global"])
        self.assertEqual(len(self.model.call_args.args[1]["changes"]), 2)

    def test_chat_manual_receipt_survives_forget_and_restart_without_swallowing_other_messages(self):
        self.update("save", key="brand", text="mint", threadId="t", branchId="b", messageId=0)
        self.update("forget", key="brand")
        self.store = DreamStore(self.path, self.model)
        self.ingest("alias=stale", messageId=0)
        self.ingest("other=branch", branchId="fork", messageId=0)
        self.ingest("else=thread", thread="s", messageId=0)
        self.ingest("project=separate", role="code", messageId=0)
        self.run_now()
        self.assertFalse(self.search("stale"))
        for expected in ("branch", "thread", "separate"):
            self.assertTrue(self.search(expected))

    def test_claiming_pending_chat_source_invalidates_inflight_generation_even_across_scopes(self):
        self.ingest("other=stale", scope="old")

        def save_while_generating(system, payload):
            self.update("save", key="brand", text="current", threadId="t", branchId="b", messageId=1)
            return select(system, payload)

        self.model.side_effect = save_while_generating
        self.assertEqual(self.store.run_due(DAY), 1)
        self.model.side_effect = select
        self.run_now()
        self.assertFalse(self.search("stale", scope="old"))
        self.assertEqual(len(self.search("current")), 2)

    def test_management_clears_pending_evidence_from_preexisting_links(self):
        for message, action in enumerate(("save", "forget", "mute")):
            key = "topic-" + action
            self.update("save", key=key, text="value-" + action, threadId="t", branchId="b", messageId=message)
            # Older stores could hold both an explicit source link and a queued raw copy.
            with closing(sqlite3.connect(self.path)) as db, db:
                db.execute("""INSERT INTO pending(space, thread, branch, message, at, user, assistant)
                              VALUES ('chat:unit:a', 't', 'b', ?, 1, ?, '')""",
                           (message, "alias-" + action + "=stale"))
            self.update(action, key=key, **({"text": "corrected"} if action == "save" else {}))
        self.run_now()
        self.assertNotIn("chat:unit:a", self.spaces_called())
        self.assertFalse(self.search("stale"))

    def test_update_returns_pre_mutation_sources_without_the_new_message(self):
        link = dict(threadId="t", branchId="b", messageId=0)
        self.assertEqual(self.update("save", key="tone", text="soft", **link), [])
        initial = self.search("soft")[0]["sources"]
        self.assertEqual(len(initial), 1)
        self.assertEqual(self.update("save", key="tone", text="warm", threadId="s", branchId="b", messageId=1),
                         initial)
        current = self.search("warm")[0]["sources"]
        self.assertEqual([r["threadId"] for r in current], ["s"])
        with self.store._db() as db:
            self.assertEqual([tuple(r) for r in db.execute("SELECT thread,active FROM sources ORDER BY at")],
                             [("t", 0), ("s", 1)])
        self.assertEqual(self.update("mute", key="tone"), current)
        self.assertEqual(self.update("unmute", key="tone"), current)
        self.chat("detach", threadId="s")
        self.assertEqual(self.search("warm")[0]["sources"], [])
        self.assertEqual(self.update("forget", key="tone"), [])
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM sources").fetchone()[0], 0)

    def test_published_correction_survives_empty_model_selection(self):
        self.ingest("paper=blue")
        self.run_now()
        self.assertEqual(self.context(scope="unfiled")[0]["text"], "blue")
        # A selector may drop new, low-priority facts. It must not lose a previously
        # selected fact merely because its old projection was revoked before consolidation.
        self.model.side_effect = lambda system, data: (
            select(system, data) if ":unit:" in data["space"] else {"items": []})
        self.ingest("paper=amber")
        self.ingest("unrelated=local")
        self.run_now()
        self.assertEqual([item["text"] for item in self.context(scope="unfiled")], ["amber"])
        self.update("forget", key="paper")
        self.run_now()
        self.assertEqual(self.context(scope="unfiled"), [])

    def test_context_never_injects_superseded_lookup_key(self):
        self.ingest("KeepBlue=KeepBlue")
        self.run_now()
        self.update("save", key="KeepBlue", text="KeepGray")
        self.run_now()
        self.assertEqual([d["text"] for d in self.context()], ["KeepGray", "KeepGray"])
        self.assertEqual([d["text"] for d in self.context("ambient")], ["KeepGray"])
        self.assertEqual([r["text"] for r in self.search("KeepBlue")], ["KeepGray", "KeepGray"])
