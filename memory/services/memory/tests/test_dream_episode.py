"""Historical details are not standing preferences or executable tasks."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock

from dreams import DAY, DreamStore, _previous, _state


class ScenarioRecall(unittest.TestCase):
    def setUp(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "dreams.db"
        self.items = []
        self.store = DreamStore(path, self.generate)
        self.seq = 0

    def generate(self, _, payload):
        if payload["space"] == "chat:global":
            return {"select": [c["ref"] for c in payload["changes"]]}
        return {"items": self.items}

    def turn(self, user, *, assistant="", scope="unfiled", at=1):
        self.seq += 1
        self.store.request("chat", "ingest", dict(threadId="t", eventId=str(self.seq), at=at,
                           user=user, assistant=assistant, scope=scope, messageId=self.seq, branchId="main"))

    def context(self, query=""):
        return self.store.request("chat", "context", dict(scope="unfiled", query=query))["dreams"]

    def save_episode(self):
        self.turn("假设客轮每小时两班，暴雨天会停吗？")
        self.items = [dict(key="客轮班次举例", text="曾举例客轮每小时两班，询问暴雨天是否停航。",
                           refs=["1"], quotes=["客轮每小时两班"], kind="episode", topic="水运")]
        self.assertEqual(self.store.run_due(2*DAY), 0)

    def test_only_explicit_recall_can_inject_hypotheses(self):
        self.save_episode()
        engine = self.store.embeddings = Mock()
        engine.scores.return_value = {}
        for query in ("", "暴雨天客轮多久一班？", "继续写客轮计划", "只考虑客轮班次"):
            self.assertEqual(self.context(query), [])
        engine.scores.assert_not_called()
        view, = self.context("上次举例的客轮班次？")
        self.assertEqual(view["id"], "chat:global")
        self.assertIn("历史情境", view["text"])
        self.assertIn("每小时两班", view["text"])
        self.assertIn("每小时两班", str(self.context("我请你比较几条客轮航线时，举的是哪种班次？")))
        self.assertIn("每小时两班", str(self.context("我这个客轮班次的要求适合哪种船？")))
        self.assertIn("每小时两班", str(self.context("我记得客轮班次有个例子？")))
        self.assertIn("每小时两班", str(self.context("我比较客轮班次时，举的例子是什么？")))
        self.assertEqual(self.context("上次客轮的例子，只考虑铁路运价"), [])
        self.assertEqual(self.context("上次提到的航班班次举例？"), [])
        self.assertNotIn("客轮班次举例", str(engine.scores.call_args_list))
        item, = self.store.request("chat", "search", dict(scope="unfiled", query="每小时"))["items"]
        self.assertEqual([s["messageId"] for s in item["sources"]], [1])
        self.store.request("chat", "update", dict(space="chat:global", id=item["id"], action="forget"))
        self.assertEqual(self.context("上次客轮的例子"), [])
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM facts").fetchone()[0], 0)

    def test_queued_forget_filters_before_scoring_and_after_io(self):
        self.save_episode()
        engine = self.store.embeddings = Mock()
        def during_lookup(query, documents):
            self.assertEqual(len(documents), 1)
            self.turn("请忘记我的客轮班次举例。", at=3*DAY)
            return {documents[0]: 1.0}
        engine.scores.side_effect = during_lookup
        self.assertEqual(self.context("还记得客轮班次吗？"), [])
        engine.scores.side_effect = None
        engine.scores.return_value = {}
        self.assertEqual(self.context("那次客轮举例？"), [])
        self.assertEqual(engine.scores.call_count, 1)
        self.assertEqual(self.store.request("chat", "search", dict(scope="unfiled", query="两班"))["items"], [])

    def test_scenario_cannot_claim_assistant_text_or_supersede_durable_records(self):
        self.turn("我通勤坐客轮")
        self.items = [dict(key="交通", kind="fact", text="我通勤坐客轮", refs=["1"])]
        self.assertEqual(self.store.run_due(2*DAY), 0)
        self.turn("假如改乘缆车呢？", assistant="每周乘坐", at=3*DAY)
        self.items = [dict(key=k, kind="episode", text="曾讨论缆车", quotes=[q], refs=["1"], replaces=r)
                      for k,q,r in [("交通", "改乘缆车", []), ("新安排", "改乘缆车", ["交通"]),
                                    ("缆车次数", "每周乘坐", [])]]
        self.assertEqual(self.store.run_due(4*DAY), 0)
        with self.store._db() as db:
            self.assertEqual([r["text"] for r in _state(db, "chat:global")], ["我通勤坐客轮"])
            self.assertEqual([r["text"] for r in _state(db, "chat:unit:unfiled")], ["我通勤坐客轮"])

    def test_semantically_identical_vectors_do_not_merge_distinct_projects(self):
        for i in range(35):
            self.turn(f"仓库{i} 使用南门通道", at=DAY*(2*i)+1)
            self.items = [dict(key=f"仓库{i}入口", kind="fact", text=f"仓库{i} 使用南门通道", refs=["1"])]
            self.assertEqual(self.store.run_due(DAY*(2*i+2)), 0)
        engine = self.store.embeddings = Mock()
        engine.neighbors.side_effect = lambda prompts, docs: {d: 1.0 for d in docs}
        with self.store._db() as db:
            rows = _state(db, "chat:unit:unfiled")
            turns = [dict(user=f"仓库{i} 改用东门", at=72*DAY) for i in (1, 34)]
            candidates = _previous(rows, turns, engine, compact=True)
            self.assertEqual({r["key"] for r in candidates[:2]}, {"仓库1入口", "仓库34入口"})
        self.turn("仓库1 改用东门", at=72*DAY)
        self.items = [dict(key="仓库1入口", kind="fact", text="仓库1 改用东门", refs=["1"])]
        self.assertEqual(self.store.run_due(73*DAY), 0)
        with self.store._db() as db:
            facts = {r["key"]: r["text"] for r in _state(db, "chat:global")}
            self.assertEqual(len(facts), 35)
            self.assertEqual(facts["仓库1入口"], "仓库1 改用东门")
            self.assertEqual(facts["仓库34入口"], "仓库34 使用南门通道")
