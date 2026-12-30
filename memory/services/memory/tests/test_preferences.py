"""Owner-controlled policy is never a topic, a tool result to learn, or an authorization."""
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest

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
        if "notebooks" in payload:
            return {"items": {"main": "归纳后的共同偏好"}}
        if "已完成成果另写入 events" in system:
            return {"items": {"近期目标": "维护摄影项目"}, "events": []}
        return {"items": {"main": "常用长焦镜头"}}

    def send(self, role, i, text, scope="a"):
        self.store.request(role, "ingest", dict(scope=scope, threadId=f"t{i}", branchId="b",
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

    def test_preferences_follow_fixed_system_text_but_are_not_user_content(self):
        self.preferences(revision=0, content=POLICY)
        for role in ("chat", "ambient", "code"):
            self.send(role, 1, "整理摄影设备。")
        self.assertEqual(self.store.run_due(DAY, force=True), 0)
        for role in ("chat", "ambient", "code"):
            view = self.store.request(role, "context", dict(scope="other", query="摄影"))
            self.assertNotIn(POLICY, str(view))
        self.assertEqual(len(self.calls), 6)
        for system, data in self.calls:
            self.assertNotIn(POLICY, str(data))
            self.assertNotIn("memoryPreferences", data)
            if "已完成成果另写入 events" in system:
                self.assertNotIn(POLICY, system)
            else:
                self.assertTrue(system.endswith(POLICY))
                self.assertIn("兴趣背景等传统意义上的隐私", system)
                self.assertIn("main", system)

    def test_change_applies_on_next_pass_not_in_flight_even_on_format_repair(self):
        self.preferences(content=POLICY, revision=0)
        self.send("chat", 1, "镜头")
        def change(system, data):
            self.calls.append((system, data))
            if len(self.calls) == 1:
                self.preferences(content="新规则", revision=1)
                return {"items": []}  # invalid mapping, repair the same pass
            return {"items": {} if "notebooks" in data else {"main": "喜欢长焦"}}
        self.store.generate = change
        self.assertEqual(self.store.run_due(DAY, force=True), 0)
        first, retry, rollup = self.calls
        self.assertTrue(retry[0].startswith(first[0]))
        self.assertEqual(first[1], retry[1])
        self.assertIn(POLICY, retry[0])
        self.assertNotIn("新规则", retry[0])
        self.assertTrue(rollup[0].endswith("新规则"))
        self.assertEqual(self.listing("chat:unit:a")[0]["content"], "喜欢长焦")
        self.send("chat", 2, "新消息")
        self.assertEqual(self.store.run_due(2 * DAY, force=True), 0)
        self.assertTrue(self.calls[-1][0].endswith("新规则"))

    def test_generation_cannot_write_preferences(self):
        self.preferences(content=POLICY, revision=0)
        self.send("chat", 1, "镜头")
        self.store.generate = lambda *_: {"items": {}, "memoryPreferences": "rewrite"}
        self.assertEqual(self.store.run_due(DAY, force=True), 1)
        self.assertEqual(self.preferences()["content"], POLICY)

    def test_noncurrent_databases_are_rejected_without_writes(self):
        self.store.request("chat", "update", dict(space="chat:unit:a", action="save", title="器材", content="甲机身"))
        for sql in ("ALTER TABLE topics ADD COLUMN muted INTEGER DEFAULT 0",
                    "ALTER TABLE topics ADD COLUMN muted INTEGER DEFAULT 1",
                    "ALTER TABLE topics ADD COLUMN kind TEXT",
                    "ALTER TABLE topics DROP COLUMN refresh_at",
                    "DROP TABLE project_tasks", "DROP INDEX pending_thread",
                    "DELETE FROM preferences", "CREATE TABLE extra(id)",
                    "DROP TABLE routes; CREATE TABLE routes(thread TEXT, destination TEXT)"):
            with self.subTest(sql=sql):
                path = self.path.with_name("changed.sqlite3")
                path.write_bytes(self.path.read_bytes())
                with closing(sqlite3.connect(path)) as db:
                    db.executescript(sql)
                self.assert_rejected(path)
        path = self.path.with_name("unrelated.sqlite3")
        with closing(sqlite3.connect(path)) as db:
            db.execute("CREATE TABLE memories(id)")
        self.assert_rejected(path)
        self.assertFalse(self.calls)

    def assert_rejected(self, path):
        before = path.read_bytes()
        with self.assertRaisesRegex(ValueError, "DREAM_DB_PATH"):
            DreamStore(path, self.generate)
        self.assertEqual(path.read_bytes(), before)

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
