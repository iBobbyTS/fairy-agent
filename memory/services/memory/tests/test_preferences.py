"""Owner-controlled policy is never a topic, a tool result to learn, or an authorization."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from dreams import DAY, DreamStore, PreferenceConflict


POLICY = "不要记住外卖订单。\n摄影器材只记录当前持有的设备。"


class Preferences(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "dream.sqlite3"
        self.calls = []
        self.store = DreamStore(self.path, self.generate)

    def preferences(self, role="chat", **data):
        return self.store.request(role, "preferences", data)

    def generate(self, system, payload):
        self.calls.append((system, payload))
        items, ignored = [], []
        for row in payload["changes"]:
            if "user" not in row:
                items.append(dict(title=row["title"], content=row["content"], refs=[row["ref"]]))
            elif "外卖" in row["user"] and payload.get("memoryPreferences"):
                ignored.append(row["ref"])
            else:
                title = "项目简介" if payload["space"].startswith("code:") else "摄影"
                items.append(dict(title=title, content=row["user"], quotes=[row["user"]], refs=[row["ref"]]))
        output = dict(items=items, ignored=ignored)
        if payload["space"].startswith("code:"):
            output["events"] = []
        return output

    def send(self, role, i, text, scope="a"):
        self.store.request(role, "ingest", dict(scope=scope, threadId=f"t{i}", branchId="b", messageId=i,
                                               at=i, eventId=str(i), user=text, assistant=""))

    def listing(self, space):
        return self.store.request("chat", "list", dict(space=space, query=""))["items"]

    def test_shared_singleton_conflict_clear_and_restart(self):
        self.assertEqual(self.preferences("ambient"), dict(content="", revision=0))
        saved = self.preferences(content=" " + POLICY + " ", revision=0)
        self.assertEqual(saved, dict(content=POLICY, revision=1))
        self.store = DreamStore(self.path, self.generate)
        self.assertEqual(self.preferences("ambient"), saved)
        self.assertEqual(self.preferences("ambient", **saved), saved)
        with self.assertRaises(PreferenceConflict):
            self.preferences("ambient", content="迟到的修改", revision=0)
        self.assertEqual(self.preferences(), saved)
        self.assertEqual(self.preferences("ambient", content="", revision=1), dict(content="", revision=2))
        self.assertEqual(self.preferences()["content"], "")
        self.assertEqual(self.store.request("chat", "spaces", {}), {"spaces": []})
        self.assertIsNone(self.store.next_due_ms())
        self.assertFalse(self.calls)

    def test_scope_and_validation_are_enforced_in_storage(self):
        for role in ("ambient", "chat"):
            for data in (dict(scope="private"), dict(content="rule"), dict(revision=0),
                         dict(revision=True, content="rule"), dict(revision=-1, content="rule"),
                         dict(content="字"*1201, revision=0), dict(content="密码：example-test", revision=0)):
                with self.subTest(role=role, data=list(data)), self.assertRaises(ValueError):
                    self.preferences(role, **data)
        for data in ({}, dict(content="overwrite", revision=0)):
            with self.assertRaises(ValueError):
                self.preferences("code", **data)
        self.assertEqual(self.preferences()["revision"], 0)

    def test_first_field_on_units_both_globals_and_peers_never_code_or_recall(self):
        self.preferences(revision=0, content=POLICY)
        self.send("chat", 1, "外卖订单号示例")
        self.send("chat", 2, "我的镜头是长焦。")
        self.send("ambient", 3, "我的设备是轻便相机。")
        self.send("code", 4, "摄影项目是一套选片工具。")
        self.assertEqual(self.store.run_due(DAY, force=True), 0)
        self.assertNotIn("外卖", str(self.listing("chat:unit:a")))
        for role in ("chat", "ambient", "code"):
            view = self.store.request(role, "context", dict(scope="other", query="摄影"))
            self.assertNotIn("外卖", str(view))
            self.assertNotIn(POLICY, str(view))
        self.assertEqual({p["space"] for _, p in self.calls}, {"chat:unit:a", "chat:global", "ambient:unit:a",
                                                           "ambient:global", "ambient:other:other", "code:unit:a"})
        for system, payload in self.calls:
            self.assertNotIn(POLICY, system)
            if payload["space"].startswith("code:"):
                self.assertNotIn("memoryPreferences", system)
                self.assertNotIn("memoryPreferences", payload)
                self.assertNotIn(POLICY, str(payload))
            else:
                self.assertTrue(system.startswith("先阅读 memoryPreferences"))
                self.assertEqual(next(iter(payload)), "memoryPreferences")
                self.assertEqual(payload["memoryPreferences"], POLICY)
                self.assertNotIn("revision", payload)
        self.assertEqual(self.preferences(), dict(content=POLICY, revision=1))

    def test_policy_is_not_part_of_limits_and_cannot_be_written_by_generation(self):
        self.preferences(content="规" * 1200, revision=0)
        for i in range(10):
            self.store.request("chat", "update", dict(space="chat:unit:a", action="save", title=f"主题{i}", content="甲"*600))
        self.assertEqual(len(self.listing("chat:unit:a")), 10)
        self.send("chat", 1, "继续")
        self.store.generate = lambda *args: dict(items=[], ignored=["1"], memoryPreferences="rewrite")
        self.assertEqual(self.store.run_due(DAY, force=True), 1)
        self.assertEqual(self.preferences(), dict(content="规"*1200, revision=1))
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM pending").fetchone()[0], 1)

    def test_policy_change_during_generation_prevents_publication_and_stale_repair(self):
        for invalid in (True, False):
            with self.subTest(invalid=invalid):
                self.calls.clear()
                self.preferences(content="", revision=self.preferences()["revision"])
                self.send("chat", 7 if invalid else 8, "外卖订单号")
                def change(system, payload):
                    result = self.generate(system, payload)
                    self.preferences("ambient", content=POLICY, revision=self.preferences()["revision"])
                    return {} if invalid else result
                self.store.generate = change
                self.assertEqual(self.store.run_due(DAY, force=True), 1)
                self.assertEqual(len(self.calls), 1)
                self.assertEqual(self.calls[0][1]["memoryPreferences"], "")
                self.assertFalse(self.listing("chat:unit:a"))
                self.store.generate = self.generate
                self.assertEqual(self.store.run_due(DAY, force=True), 0)
                self.assertEqual(self.calls[-1][1]["memoryPreferences"], POLICY)
                self.assertFalse(self.listing("chat:unit:a"))

    def test_retry_and_code_are_independent_of_preference_edits(self):
        self.preferences(content=POLICY, revision=0)
        self.send("ambient", 1, "长焦镜头")
        self.send("code", 2, "选片工具")
        def attempt(system, payload):
            result = self.generate(system, payload)
            if len(self.calls) == 1:
                return {}
            if payload["space"].startswith("code:"):
                self.preferences(content="新规则", revision=1)
            return result
        self.store.generate = attempt
        self.assertEqual(self.store.run_due(DAY, force=True), 0)
        self.assertEqual([p["memoryPreferences"] for _,p in self.calls[:2]], [POLICY, POLICY])
        self.assertEqual(self.calls[-1][1]["memoryPreferences"], "新规则")
        self.assertEqual(self.listing("code:unit:a")[0]["content"], "选片工具")

    def test_upgrade_discards_only_obsolete_marker_without_changing_notebook(self):
        self.store.request("chat", "update", dict(space="chat:unit:a", action="save", title="器材", content="甲机身"))
        self.store.request("chat", "update", dict(space="chat:unit:a", action="mute", title="器材"))
        before = self.listing("chat:unit:a")
        with self.store._db(write=True) as db:
            db.execute("DROP TABLE preferences")
            db.execute("ALTER TABLE topics ADD COLUMN manual INTEGER DEFAULT 0")
            db.execute("UPDATE topics SET manual=1")
        self.store = DreamStore(self.path, self.generate)
        self.assertEqual(self.listing("chat:unit:a"), before)
        self.assertEqual(self.preferences("ambient"), dict(content="", revision=0))
        with self.store._db() as db:
            self.assertNotIn("manual", {r[1] for r in db.execute("PRAGMA table_info(topics)")})

    def test_preferences_are_not_a_command_to_modify_existing_articles(self):
        self.send("chat", 1, "我收藏邮票")
        self.assertEqual(self.store.run_due(DAY, force=True), 0)
        before = self.listing("chat:unit:a")
        self.calls.clear()
        self.preferences("ambient", content="以后不要记住收藏。", revision=0)
        self.assertEqual(self.store.run_due(DAY * 2), 0)
        self.assertFalse(self.calls)
        self.assertEqual(before, self.listing("chat:unit:a"))
        view = self.store.request("chat", "context", dict(scope="a", query="以后不要"))
        self.assertNotIn("以后不要", str(view))
        self.assertFalse(self.store.request("chat", "list", dict(space="chat:global", query="以后不要"))["items"])

    def test_edit_is_an_ordinary_topic_and_can_be_merged(self):
        with patch("dreams.time.time_ns", return_value=10_000_000):
            self.store.request("chat", "update", dict(space="chat:unit:a", title="机身", content="甲机身", action="save"))
        self.send("chat", 11, "乙镜头")
        def combine(system, payload):
            if payload["space"] == "chat:unit:a":
                self.assertNotIn("manual", json.dumps(payload))
                self.assertNotIn("manual", system)
                return dict(items=[dict(title="摄影", content="甲机身搭配乙镜头", replaces=["机身"], refs=["1"], quotes=["乙镜头"])])
            return self.generate(system, payload)
        self.store.generate = combine
        self.assertEqual(self.store.run_due(DAY, force=True), 0)
        self.assertEqual([i["title"] for i in self.listing("chat:unit:a")], ["摄影"])
        with self.store._db() as db:
            self.assertNotIn("manual", {r[1] for r in db.execute("PRAGMA table_info(topics)")})
