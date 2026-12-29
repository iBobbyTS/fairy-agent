"""Exercise the complete previous notebook, deltas and capacity through public store operations."""
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock

from dreams import DAY, DreamStore


class Notebooks(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "test.topics"
        self.writer = Mock()
        self.store = DreamStore(self.path, self.writer)
        self.seq = 0
        self.start = int(datetime(2026, 12, 21, 8).timestamp()) * 1000

    def send(self, text, scope="art", thread="thread-private", role="chat", title="摄影"):
        self.seq += 1
        data = dict(scope=scope, threadId=thread, branchId="hidden-branch", eventId=str(self.seq),
                    at=self.start + self.seq * 60_000, user=text, assistant="")
        if role == "chat":
            data["conversationTitle"] = title
        self.store.request(role, "ingest", data)

    def close(self, *deltas):
        self.writer.reset_mock()
        self.writer.side_effect = [{"items": delta} for delta in deltas]
        self.assertEqual(self.store.run_due(self.start + DAY, force=True), 0)
        self.assertEqual(self.writer.call_count, len(deltas))
        return [call.args[1] for call in self.writer.call_args_list]

    def listing(self, space="chat:unit:art"):
        rows = self.store.request("chat", "list", dict(space=space, query=""))["items"]
        return {row["title"]: row for row in rows}

    def test_complete_previous_and_only_changed_articles_after_reopen(self):
        self.send("我有甲相机")
        self.send("我住在湖城", thread="elsewhere", title="近况")
        self.send("买了镜头")
        initial = {"main": "住在湖城", "摄影": "甲相机", "器材": "镜头"}
        unit, rollup = self.close(initial, {"main": "摄影爱好者"})
        self.assertEqual(unit, {
            "date": "2026-12-21", "previous": {"main": ""},
            "conversations": [{"摄影": [["08:01", "我有甲相机", ""], ["08:03", "买了镜头", ""]]},
                              {"近况": [["08:02", "我住在湖城", ""]]}],
        })
        self.assertEqual(rollup, {"previous": {"main": ""}, "notebooks": [initial]})
        original = self.listing()
        self.store = DreamStore(self.path, self.writer)
        self.send("另买了35毫米镜头")
        delta = {"摄影": "甲相机配35毫米镜头"}
        unit, rollup = self.close(delta, {})
        self.assertEqual(unit["previous"], initial)
        self.assertEqual(rollup, {"previous": {"main": "摄影爱好者"}, "notebooks": [delta]})
        current = self.listing()
        for unchanged in ("main", "器材"):
            self.assertEqual(original[unchanged], current[unchanged])
        self.assertEqual(original["摄影"]["id"], current["摄影"]["id"])
        self.assertEqual(current["摄影"]["content"], delta["摄影"])
        self.send("卖掉了甲，只有35毫米镜头")
        _, rollup = self.close({"摄影": "只有35毫米镜头", "器材": None}, {})
        self.assertEqual(rollup["notebooks"], [{"摄影": "只有35毫米镜头"}])
        self.assertEqual(set(self.listing()), {"main", "摄影"})
        self.assertNotIn("甲相机", str(self.listing()))
        self.assertEqual(self.listing("chat:global")["main"]["content"], "摄影爱好者")

    def test_merge_under_pressure_checks_final_capacity_atomically(self):
        self.send("九个独立主题")
        topics = {f"领域{i}": f"旧内容{i}" for i in range(9)}
        self.close(topics, {})
        original = self.listing()
        self.assertEqual(original["main"]["content"], "")
        self.send("新增线索")
        self.writer.side_effect = None
        self.writer.return_value = {"items": {"领域1": "改动", "另一篇": "超出容量"}}
        self.assertEqual(self.store.run_due(self.start + DAY, force=True), 1)
        self.assertEqual(self.listing(), original)
        failed = self.writer.call_args.args[1]
        self.assertEqual(failed["previous"], {"main": "", **topics})
        merged = "旧内容1与旧内容2，新增线索"
        unit, rollup = self.close({"综合": merged, "领域1": None, "领域2": None}, {})
        self.assertEqual(unit, failed)
        self.assertEqual(rollup["notebooks"], [{"综合": merged}])
        current = self.listing()
        self.assertEqual(set(current), (set(original) - {"领域1", "领域2"}) | {"综合"})
        self.assertEqual(current["综合"]["content"], merged)
        self.close()

    def test_forget_frees_capacity_and_previous_never_loses_main(self):
        target = dict(space="chat:unit:art", title="隐藏")
        self.store.request("chat", "update", dict(target, content="密" * 1200, action="save"))
        self.store.request("chat", "update", dict(target, action="forget"))
        self.send("继续")
        articles = {str(i): "长" * 1200 for i in range(5)}
        unit, _ = self.close(articles, {})
        self.assertEqual(unit["previous"], {"main": ""})
        self.assertEqual({k: row["content"] for k, row in self.listing().items()}, {"main": "", **articles})
        system = self.writer.call_args_list[0].args[0].replace(",", "")
        for limit in ("10", "1200", "6000"):
            self.assertIn(limit, system)

    def test_synthesis_keeps_separate_books_even_when_titles_overlap(self):
        self.send("住在河畔", "home")
        self.send("摄影爱好", "studio", thread="studio")
        home = {"main": "住在河畔", "活动": "散步"}
        studio = {"main": "摄影爱好", "活动": "冲洗胶片"}
        _, _, rollup = self.close(home, studio, {"main": "河畔的摄影爱好者"})
        self.assertCountEqual(rollup["notebooks"], [home, studio])
        self.assertEqual(self.listing("chat:unit:home")["活动"]["content"], "散步")
        self.assertEqual(self.listing("chat:unit:studio")["活动"]["content"], "冲洗胶片")
        self.assertIn("河畔的摄影爱好者", str(self.store.request("ambient", "context", dict(scope="bot"))))
        self.store.request("chat", "update", dict(space="chat:unit:home", title="活动", action="forget"))
        self.close()
        self.assertEqual(self.listing("chat:global")["main"]["content"], "河畔的摄影爱好者")
        self.assertEqual(self.listing("chat:unit:studio")["活动"]["content"], "冲洗胶片")

    def test_empty_delta_consumes_the_input_without_creating_an_article(self):
        self.send("这次请写邮件")
        self.close({})
        self.store = DreamStore(self.path, self.writer)
        self.close()
        for space in ("chat:unit:art", "chat:global"):
            self.assertFalse(self.listing(space))
        self.assertFalse(self.store.request("chat", "context", {"scope": "art"})["dreams"])

    def test_ambient_uses_the_same_compact_complete_notebook(self):
        previous = {"main": ""}
        for i in range(5):
            text = f"目前考察第{i}条路线"
            self.send(text, role="ambient")
            unit, rollup = self.close({"main": text}, {})
            self.assertEqual(unit["previous"], previous)
            self.assertEqual(rollup, {"previous": {"main": ""}, "notebooks": [{"main": text}]})
            previous = {"main": text}
        self.assertEqual(set(self.listing("ambient:unit:art")), {"main"})
        self.assertIn("第4条", str(self.store.request("ambient", "context", dict(scope="art"))))
