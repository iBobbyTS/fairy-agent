"""Exercise manual edits, delayed arrivals and durable receipts through the daily queue."""
from datetime import datetime
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from dreams import DreamStore


def stamp(day):
    return int(datetime(2026, 12, day, 9).timestamp()) * 1000


class TopicLifecycle(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "dream.sqlite3"
        self.model = Mock(side_effect=self.organize)
        self.store = DreamStore(self.path, self.model)
        self.edit = stamp(22)
        self.enterContext(patch("dreams.time.time_ns", return_value=self.edit * 1_000_000))
        self.enterContext(patch("dreams.time.time", return_value=stamp(26) / 1000))

    @staticmethod
    def organize(system, payload):
        if "notebooks" in payload:
            return {"items": {k: v for book in payload["notebooks"] for k, v in book.items()}}
        items, events = {}, []
        for conversation in payload["conversations"]:
            for at, user, answer in next(iter(conversation.values())):
                if answer.startswith("已新增"):
                    events.append([at, "feature", "GUI", answer[3:-1]])
                else:
                    title, content = (user or answer).split("=", 1)
                    items[title] = content
        if events or "近期目标" in items:
            return {"items": items, "events": events}
        return {"items": items}

    def send(self, role, n, at, user="", answer=""):
        data = dict(scope="one", eventId=str(n), threadId="thread", branchId="b",
                    user=user, assistant=answer, at=at)
        self.assertEqual(self.store.request(role, "ingest", data), {"ok": True})

    def close(self):
        self.assertEqual(self.store.run_due(stamp(26), force=True), 0)

    def edit_topic(self, role, title, content=None):
        data = dict(space=role + ":unit:one", title=title, action="forget" if content is None else "save")
        if content is not None:
            data["content"] = content
        self.assertEqual(self.store.request("chat", "update", data), {"ok": True})

    def articles(self, space):
        rows = self.store.request("chat", "list", dict(space=space, query=""))["items"]
        return {row["title"]: row["content"] for row in rows}

    def public(self):
        return str(self.store.request("ambient", "context", dict(scope="desk")))

    def test_forgotten_timeline_accepts_late_events_but_not_duplicate_receipts(self):
        self.send("code", 1, stamp(21), answer="已新增表格导出。")
        self.close()
        self.assertIn("表格导出", self.public())
        self.edit_topic("code", "近期时间线")
        self.assertNotIn("表格导出", self.public())
        self.store = DreamStore(self.path, self.model)
        # A re-delivery with the original receipt and a later timestamp is still a duplicate.
        self.send("code", 1, stamp(24), answer="已新增表格导出。")
        self.send("code", 2, self.edit, answer="已新增延迟到达。")
        self.send("code", 3, self.edit + 1, answer="已新增夜间模式。")
        self.close()
        text = self.public()
        self.assertIn("夜间模式", text)
        self.assertNotIn("表格导出", text)
        self.assertIn("延迟到达", text)
        self.send("code", 4, self.edit - 50, answer="已新增再次迟到。")
        self.close()
        self.assertIn("再次迟到", self.public())
        self.assertIn("夜间模式", self.public())

    def test_code_manual_goal_is_previous_not_a_time_barrier(self):
        self.send("code", 1, stamp(21), "近期目标=选片")
        self.close()
        self.edit_topic("code", "近期目标", "先支持离线选片")
        self.send("code", 2, self.edit, "近期目标=迟到的方案")
        self.send("code", 3, self.edit + 1, "近期目标=下一步实现打印")
        self.close()
        payload = self.model.call_args.args[1]
        self.assertEqual(payload["previous"], {"近期目标": "先支持离线选片"})
        conversation, = payload["conversations"]
        self.assertEqual(next(iter(conversation.values())), [
            ["09:00", "近期目标=迟到的方案", ""], ["09:00", "近期目标=下一步实现打印", ""],
        ])
        self.assertIn("下一步实现打印", self.public())
        self.send("code", 4, self.edit - 5, "近期目标=旧选片")
        self.close()
        self.assertEqual(self.articles("code:unit:one"), {"近期目标": "旧选片"})
        self.assertIn("旧选片", self.public())
        self.assertNotIn("下一步实现打印", str(self.store.request("code", "context", dict(scope="one"))))

    def test_model_can_revise_manual_topics_from_questions_and_suggestions(self):
        self.edit_topic("chat", "摄影", "已有长焦镜头")
        for n, (user, answer, old, new) in enumerate([
            ("", "摄影=建议广角镜头", "已有长焦镜头", "建议广角镜头"),
            ("摄影=考虑微距？", "", "建议广角镜头", "考虑微距？"),
        ]):
            self.send("chat", n, stamp(21) + n, user, answer)
            self.close()
            unit, rollup = [c.args[1] for c in self.model.call_args_list[-2:]]
            self.assertEqual(unit["previous"], {"main": "", "摄影": old})
            self.assertEqual(rollup["notebooks"], [{"摄影": new}])
            for space in ("chat:unit:one", "chat:global"):
                self.assertEqual(self.articles(space), {"main": "", "摄影": new})

    def test_concurrent_manual_edit_does_not_veto_the_generated_delta(self):
        self.send("chat", 1, stamp(21), "摄影=新购微距")

        def edit_during_generation(system, payload):
            if "conversations" in payload:
                self.edit_topic("chat", "摄影", "长焦")
                self.edit_topic("chat", "旅行", "湖边")
            return self.organize(system, payload)

        self.model.side_effect = edit_during_generation
        self.close()
        self.assertEqual(self.articles("chat:unit:one"), {"main": "", "摄影": "新购微距", "旅行": "湖边"})
        self.assertEqual(self.model.call_count, 2)

    def test_forget_does_not_block_late_information_or_reset_receipts(self):
        self.send("chat", 1, stamp(21), "器材=旧相机")
        self.close()
        self.send("chat", 2, self.edit - 1, "器材=旧相机")
        self.edit_topic("chat", "器材")
        self.assertNotIn("器材", self.articles("chat:unit:one"))
        self.assertEqual(self.articles("chat:global")["器材"], "旧相机")
        self.store = DreamStore(self.path, self.model)
        self.send("chat", 1, stamp(24), "器材=重复消息")
        self.close()
        for space in ("chat:unit:one", "chat:global"):
            self.assertEqual(self.articles(space), {"main": "", "器材": "旧相机"})
