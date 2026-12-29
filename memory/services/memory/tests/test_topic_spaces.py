"""The model proposes rewrites; the real store owns capacity, provenance and scheduling."""
import json
from pathlib import Path
import tempfile
import unittest

from dreams import DAY, DreamStore


def article(title, content, *quotes, **kw):
    return dict(title=title, content=content, refs=[str(i + 1) for i in range(len(quotes))],
                quotes=list(quotes), **kw)


class Notebooks(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "test.topics"
        self.store = DreamStore(self.path, self.writer)
        self.seq = 0
        self.calls = []
        self.outputs = []

    def send(self, text, scope="art", thread="thread-private", role="chat"):
        self.seq += 1
        self.store.request(role, "ingest", dict(scope=scope, threadId=thread, branchId="hidden-branch",
                                               messageId=self.seq, eventId=str(self.seq), at=self.seq * DAY,
                                               user=text, assistant=""))

    def writer(self, system, payload):
        self.calls.append(payload)
        if ":unit:" in payload["space"]:
            return self.outputs.pop(0)
        if hasattr(self, "rollup"):
            return self.rollup(payload["changes"])
        return dict(items=[], ignored=[r["ref"] for r in payload["changes"]])

    def close(self, *outputs, failed=0):
        self.outputs = list(outputs)
        self.assertEqual(self.store.run_due((self.seq + 1) * DAY, force=True), failed)
        self.assertFalse(self.outputs)

    def listing(self, space="chat:unit:art"):
        return self.store.request("chat", "list", dict(space=space, query=""))["items"]

    def test_rewrite_complete_notebook_unchanged_titles_and_reopen(self):
        self.send("我有甲相机")
        self.send("我住在湖城", thread="elsewhere")
        self.close(dict(items=[article("摄影", "甲相机", "甲相机"),
                               dict(title="生活", content="住在湖城", refs=["2"], quotes=["住在湖城"], kind="core")]))
        original = {r["title"]:r for r in self.listing()}
        self.store = DreamStore(self.path, self.writer)
        self.send("另买了35毫米镜头")
        self.close(dict(items=[article("摄影", "甲相机配35毫米镜头", "35毫米镜头", retain=True)]))
        unit = self.calls[-2]
        self.assertEqual({r["content"] for r in unit["previous"]}, {"住在湖城", "甲相机"})
        self.assertNotIn("hidden-branch", json.dumps(unit))
        self.assertNotIn("thread-private", json.dumps(unit))
        self.assertEqual([c["group"] for c in self.calls[0]["changes"]], [1,2])
        now = {r["title"]:r for r in self.listing()}
        self.assertEqual(original["生活"], now["生活"])
        self.assertEqual(original["摄影"]["id"], now["摄影"]["id"])
        self.assertEqual(now["摄影"]["content"], "甲相机配35毫米镜头")
        self.assertEqual(len(now["摄影"]["sources"]), 2)
        self.send("卖掉了甲，只有35毫米镜头")
        self.close(dict(items=[article("摄影", "只有35毫米镜头", "只有35毫米镜头")]))
        photo, = [r for r in self.listing() if r["title"] == "摄影"]
        self.assertEqual([r["messageId"] for r in photo["sources"]], [4])
        self.assertNotIn("甲相机", str(self.listing()))

    def test_merge_prior_articles_under_pressure_is_atomic(self):
        self.send("十个独立主题")
        self.close(dict(items=[article(f"领域{i}", f"旧内容{i}", "十个独立主题") for i in range(10)]))
        original = self.listing()
        self.send("新增线索")
        overflow = dict(items=[article("另一篇", "新增线索", "新增线索")])
        self.close(overflow, overflow, failed=1)
        self.close(overflow, dict(items=[], ignored=["1"]), failed=1)
        self.assertEqual(self.listing(), original)
        self.assertEqual(len(self.calls[-1]["previous"]), 10)
        recovered = dict(items=[article("综合", "旧内容1与旧内容2，新增线索", "新增线索", replaces=["领域1", "领域2"])])
        self.close(overflow, recovered)
        self.assertEqual(len(self.listing()), 9)
        merged, = [i for i in self.listing() if i["title"] == "综合"]
        self.assertEqual(len(merged["sources"]), 2)
        with self.store._db() as db:
            self.assertFalse(db.execute("SELECT 1 FROM pending").fetchone())

    def test_muted_rows_consume_capacity_but_never_enter_generation(self):
        self.store.request("chat", "update", dict(space="chat:unit:art", title="隐藏", content="密"*1200, action="save"))
        self.store.request("chat", "update", dict(space="chat:unit:art", title="隐藏", action="mute"))
        self.send("继续")
        oversized = dict(items=[article(str(i), "长"*999, "继续") for i in range(5)])
        self.close(oversized, oversized, failed=1)
        self.assertEqual(len(self.listing()), 1)
        self.assertFalse(self.calls[-1]["previous"])
        self.assertEqual(self.calls[-1]["limits"], {"topics":9, "characters":4800})
        self.close(dict(items=[article("随笔", "短"*1201, "继续")]),
                   dict(items=[article("随笔", "有效正文", "继续")]))
        self.assertEqual(len(self.listing()), 2)

    def test_synthesis_recalled_across_units_and_revoked_on_dependency_change(self):
        self.send("住在河畔", "home")
        self.send("摄影爱好", "studio")
        self.rollup = lambda changes: dict(items=[dict(title="个人背景", kind="core", content="河畔的摄影爱好者",
                                                     refs=[r["ref"] for r in changes])])
        self.close(dict(items=[article("生活", "住在河畔", "住在河畔")]),
                   dict(items=[article("兴趣", "摄影爱好", "摄影爱好")]))
        combined, = self.listing("chat:global")
        self.assertEqual(len(combined["sources"]), 2)
        self.assertEqual(combined["content"], "河畔的摄影爱好者")
        self.assertIn("河畔的摄影爱好者", str(self.store.request("ambient", "context", dict(scope="bot"))))
        self.store.request("chat", "update", dict(space="chat:unit:home", title="生活", action="forget"))
        self.assertFalse(self.listing("chat:global"))
        self.assertNotIn("河畔", str(self.store.request("ambient", "context", dict(scope="bot"))))
        self.assertEqual(len(self.listing("chat:unit:studio")), 1)

    def test_no_episode_or_hidden_topic_corpus(self):
        self.send("这次请写邮件")
        wrong = dict(items=[article("历史", "曾要求写邮件", "这次请写邮件", kind="episode")])
        self.close(wrong, wrong, failed=1)
        self.close(dict(items=[], ignored=["1"]))
        with self.store._db() as db:
            self.assertFalse(db.execute("SELECT 1 FROM topics").fetchone())
            self.assertFalse(db.execute("SELECT 1 FROM pending").fetchone())
            self.assertFalse(db.execute("SELECT 1 FROM sqlite_master WHERE name LIKE '%vector%'").fetchone())

    def test_ambient_uses_the_same_compact_complete_notebook(self):
        for i in range(5):
            text = f"目前考察第{i}条路线"
            self.send(text, role="ambient")
            self.close(dict(items=[article("行程", text, text)]))
            self.assertEqual(len(self.calls[-2]["previous"]), int(i > 0))
        self.assertEqual(len(self.listing("ambient:unit:art")), 1)
        self.assertIn("第4条", str(self.store.request("ambient", "context", dict(scope="art"))))
