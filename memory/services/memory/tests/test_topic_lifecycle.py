"""Exercise time barriers against the real daily queue and project views."""
from datetime import datetime
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from dreams import DreamStore


def stamp(day):
    return int(datetime(2026, 12, day, 9).timestamp()) * 1000


class TopicLifecycle(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "dream.sqlite3"
        self.store = DreamStore(self.path, self.organize)
        self.edit = stamp(22)
        self.enterContext(patch("dreams.time.time_ns", return_value=self.edit * 1_000_000))
        self.enterContext(patch("dreams.time.time", return_value=stamp(26) / 1000))
        self.calls = []

    def organize(self, system, payload):
        self.calls.append(payload)
        items, events = [], []
        code = payload["space"].startswith("code:")
        for row in payload["changes"]:
            ref = row["ref"]
            if "user" not in row:
                items.append(dict(title=row["title"], content=row["content"], refs=[ref], kind="core"))
            elif code and row["assistant"].startswith("已新增"):
                events.append(dict(kind="feature", title=row["assistant"][3:-1], aspect="GUI", ref=ref,
                                   quote=row["assistant"]))
            else:
                line = row["user"] or row["assistant"]
                title, content = line.split("=", 1)
                items.append(dict(title=title, content=content, refs=[ref], quotes=[content]))
        result = dict(items=items, ignored=[])
        if code:
            result["events"] = events
        return result

    def send(self, role, n, at, user="", answer=""):
        self.store.request(role, "ingest", dict(scope="one", eventId=str(n), threadId="thread", branchId="b",
                                               messageId=n, user=user, assistant=answer, at=at))

    def close(self):
        self.assertEqual(self.store.run_due(stamp(26), force=True), 0)

    def edit_topic(self, role, title, content=None):
        data = dict(space=role + ":unit:one", title=title, action="forget" if content is None else "save")
        if content is not None:
            data["content"] = content
        return self.store.request("chat", "update", data)

    def public(self):
        return str(self.store.request("ambient", "context", dict(scope="desk")))

    def test_deleted_timeline_does_not_restore_late_events_or_block_a_new_feature(self):
        self.send("code", 1, stamp(21), answer="已新增表格导出。")
        self.close()
        self.assertIn("表格导出", self.public())
        self.edit_topic("code", "近期时间线")
        self.assertNotIn("表格导出", self.public())
        self.store = DreamStore(self.path, self.organize)
        # A re-delivery with the original receipt and a later timestamp is still a duplicate.
        self.send("code", 1, stamp(24), answer="已新增表格导出。")
        self.send("code", 2, self.edit, answer="已新增延迟到达。")
        self.send("code", 3, self.edit + 1, answer="已新增夜间模式。")
        self.close()
        text = self.public()
        self.assertIn("夜间模式", text)
        self.assertNotIn("表格导出", text)
        self.assertNotIn("延迟到达", text)
        self.send("code", 4, self.edit - 50, answer="已新增再次迟到。")
        self.close()
        self.assertNotIn("再次迟到", self.public())
        self.assertIn("夜间模式", self.public())

    def test_manual_code_goal_uses_milliseconds_not_model_minutes(self):
        self.send("code", 1, stamp(21), "近期目标=选片")
        self.close()
        self.edit_topic("code", "近期目标", "先支持离线选片")
        self.send("code", 2, self.edit, "近期目标=迟到的方案")
        self.send("code", 3, self.edit + 1, "近期目标=下一步实现打印")
        self.close()
        self.assertEqual(self.calls[-1]["changes"][0]["at"], self.calls[-2]["changes"][0]["at"])
        self.assertEqual(self.calls[-1]["previous"][0]["content"], "先支持离线选片")
        self.assertIn("下一步实现打印", self.public())
        self.assertIn("下一步实现打印", str(self.store.request("code", "context", dict(scope="one"))))
        self.send("code", 4, self.edit - 5, "近期目标=旧选片")
        self.close()
        self.assertIn("下一步实现打印", self.public())

    def test_chat_manual_correction_resists_suggestions_then_accepts_new_user_information(self):
        self.edit_topic("chat", "摄影", "已有长焦镜头，主要拍鸟。")
        for n, (user, answer) in enumerate([("", "摄影=建议入手广角镜头"), ("摄影=我买广角镜头好吗？", "")]):
            self.send("chat", n, self.edit + n + 1, user, answer)
            self.close()
            self.assertIn("已有长焦镜头", self.public())
            self.assertNotIn("广角", self.public())
        self.send("chat", 3, stamp(23), "摄影=已有长焦镜头，主要拍鸟。新购一支微距。")
        self.close()
        self.assertIn("新购一支微距", self.public())
        item, = self.store.request("chat", "list", dict(space="chat:unit:one", query=""))["items"]
        self.assertEqual(set(item), {"id", "title", "content", "kind", "updatedAt", "sources", "muted"})
        self.assertEqual([s["messageId"] for s in item["sources"]], [3])

    def test_cited_statement_not_an_unrelated_question_controls_a_manual_update(self):
        self.edit_topic("chat", "摄影", "保留长焦。")
        self.send("chat", 1, stamp(23), "摄影=新购微距。怎么搭配？")
        self.store.generate = lambda system, payload: (
            dict(items=[dict(title="摄影", content="保留长焦，另购微距。", refs=["1"], quotes=["新购微距"])])
            if ":unit:" in payload["space"] else self.organize(system, payload))
        self.close()
        self.assertIn("另购微距", self.public())

    def test_reusing_a_title_after_deletion_does_not_replay_a_previous_source(self):
        self.send("chat", 1, stamp(21), "器材=旧相机")
        self.close()
        self.edit_topic("chat", "器材")
        self.send("chat", 2, self.edit - 1, "别名=旧相机")
        self.send("chat", 3, self.edit, "器材=早先的旧相机")
        self.send("chat", 4, self.edit + 1, "器材=新相机")
        self.close()
        self.assertIn("新相机", self.public())
        self.assertNotIn("旧相机", self.public())
        result = self.store.request("chat", "list", dict(space="chat:unit:one", query=""))
        self.assertEqual(len(result["items"]), 1)
        self.assertNotIn("next", result)
