import io
import json
from contextlib import redirect_stderr
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock

from dream_embedding import Embeddings
from dream_rank import rank
from dreams import DreamStore


class Retrieval(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.store = DreamStore(Path(root)/"dream", None)
        self.space = "chat:unit:local"

    def save(self, key, text, space=None):
        self.store.request("chat", "update", dict(action="save", space=space or self.space, key=key, text=text))

    def read(self, query, scope="local"):
        return self.store.request("chat", "context", dict(scope=scope, query=query))["dreams"]

    def test_no_unrelated_filler_and_matching_does_not_select_a_whole_topic(self):
        self.save("key", "红杉周报每周一提交")
        self.save("other", "办公室桌椅预算待定")
        with self.store._db(write=True) as db:
            db.execute("UPDATE facts SET topic='工作'")
        self.assertEqual(self.read("火车票怎么买"), [])
        self.assertEqual(self.read("红杉周报")[0]["text"], "【工作·状态】红杉周报每周一提交")

    def test_correction_masks_old_context_and_search_without_writing_unverified_facts(self):
        self.save("schedule", "红杉周报周三交")
        self.save("unrelated", "红杉设计稿周四交")
        correction = "更正，红杉周报改为周五交。"
        self.assertNotIn("周三", str(self.read(correction)))
        self.assertIn("周三", str(self.read("红杉周报")))
        pending = dict(eventId="1", user=correction, assistant="", at=int(time.time()*1000)+5, threadId="t", scope="local")
        self.store.request("chat", "ingest", pending)
        self.assertNotIn("周三", str(self.read("周报")))
        self.assertNotIn("周五", str(self.read("周报")))
        self.assertIn("设计稿", str(self.read("设计稿")))
        self.assertFalse(self.store.request("chat", "search", dict(scope="local", query="周报"))["items"])
        self.store.request("chat", "move", dict(threadId="t", scope="other"))
        self.assertIn("周三", str(self.read("红杉周报")))

    def test_correction_and_forget_before_a_question_do_not_mask_the_question_subject(self):
        self.save("home", "用户目前住在南湖")
        self.save("date", "海岛采风原计划定在周五")
        self.save("other", "画册封面采用小楷")
        self.store.embeddings = Mock()
        self.store.embeddings.scores.return_value = {}
        self.read("请忘记我的住址。更正：海岛采风改为周一。画册封面怎么做？")
        self.assertEqual(self.store.embeddings.scores.call_args.args[1], ["画册封面采用小楷"])
        self.read("假如我搬到南湖。海岛采风改为周一合适吗？")
        self.assertEqual(len(self.store.embeddings.scores.call_args.args[1]), 3)
        self.read("Please forget my home address. What font did I use?")
        self.assertNotIn("用户目前住在南湖", self.store.embeddings.scores.call_args.args[1])

    def test_current_decision_criterion_overrides_associated_preferences_only_for_this_turn(self):
        self.save("old", "出行优先选择安静的车厢")
        self.save("fare", "出行票价不能超过二百元")
        with self.store._db(write=True) as db:
            db.execute("UPDATE facts SET kind='preference', topic='出行'")
        result = self.read("出行方案只考虑票价，不考虑车厢环境")
        self.assertIn("二百元", str(result))
        self.assertNotIn("安静", str(result))
        self.assertIn("安静", str(self.read("出行要什么车厢")))

    def test_explicit_relocation_suppresses_home_not_office_or_relative(self):
        self.save("home", "用户目前住在南京")
        self.save("office", "公司办公室位于南京")
        self.save("other", "父母住在南京")
        for query in ("我搬到苏州了。", "I now live in Paris", "请忘记我的住址"):
            with self.subTest(query=query):
                sent = []
                self.store.embeddings = Mock()
                self.store.embeddings.scores.side_effect = lambda q, docs: sent.extend(docs) or {}
                self.read(query)
                self.assertCountEqual(sent, ["公司办公室位于南京", "父母住在南京"])
        for query in ("如果我搬到苏州呢？", "公司搬到苏州了", "我的朋友搬到苏州了"):
            sent = []
            self.read(query)
            self.assertIn("用户目前住在南京", sent)

    def test_visible_only_and_recheck_after_embedding_io(self):
        self.save("city", "工作地点为南京")
        self.save("gone", "不应发送", "chat:unit:another")
        def score(query, documents):
            self.assertEqual(documents, ["工作地点为南京"])
            self.assertEqual(query, "在哪上班")
            self.store.request("chat", "update", dict(action="mute", space=self.space, key="city"))
            return {documents[0]: 0.86}
        self.store.embeddings = Mock()
        self.store.embeddings.scores.side_effect = score
        self.assertEqual(self.read("在哪上班"), [])
        self.store.embeddings.scores.assert_called_once()

    def test_weak_match_does_not_reopen_an_unrelated_task(self):
        self.save("old", "待汇总项目分析和参考资料")
        with self.store._db(write=True) as db:
            db.execute("UPDATE facts SET topic='行车路线',kind='open',manual=0")
        self.store.embeddings = Mock()
        self.store.embeddings.scores.return_value = {"行车路线 待汇总项目分析和参考资料": 0.23}
        self.assertFalse(self.read("帮我汇总学习资料和项目分析"))
        self.assertTrue(self.read("之前的项目分析进度？"))
        self.assertTrue(self.read("行车路线分析"))

    def test_trained_scores_are_distinct_from_word_and_concept_baselines(self):
        docs = {1:"工作地点为南京", 2:"红杉周报周三交"}
        self.assertEqual(rank("在哪上班", docs), [])
        for mode in ("embedding", "hybrid"):
            self.assertEqual(rank("在哪上班", docs, semantic={docs[1]:.76, docs[2]:.23}, mode=mode), [1])


class EmbeddingTransport(unittest.TestCase):
    def test_no_insecure_url_redirect_or_bad_vector(self):
        for url in ("http://host/api", "https://host/?key=abc", "https://user@host/"):
            with self.assertRaises(ValueError):
                Embeddings(url, "test", "embed")
        service = Embeddings("https://example.org/api", "test", "embed")
        self.addCleanup(service.pool.shutdown)
        service.connection = Mock()
        response = io.BytesIO(json.dumps({"data":[{"index":0, "embedding":[0]*256}]}).encode())
        response.status = 200
        service.connection.getresponse.return_value = response
        with redirect_stderr(io.StringIO()):
            self.assertEqual(service.scores("query", ["doc"]), {})
            self.assertEqual(service.scores("query", ["doc"]), {})
        service.connection.request.assert_called_once()
        self.assertFalse(service.cache)

    def test_reordered_batch_reuses_only_documents(self):
        service = Embeddings("https://example.org/api", "test", "embed")
        self.addCleanup(service.pool.shutdown)
        def response(n):
            rows = [dict(index=i, embedding=[2]+[0]*255) for i in reversed(range(n))]
            result = io.BytesIO(json.dumps({"data":rows}).encode())
            result.status = 200
            return result
        service.connection = Mock()
        service.connection.getresponse.side_effect = [response(2), response(1)]
        for _ in range(2):
            self.assertEqual(service.scores("query", ["document"]), {"document": 1})
        sent = [json.loads(c.args[2])["input"] for c in service.connection.request.call_args_list]
        self.assertEqual(sent, [["query", "document"], ["query"]])
