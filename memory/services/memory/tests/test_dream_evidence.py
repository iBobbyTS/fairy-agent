import tempfile
import unittest
from pathlib import Path

import dreams
from dreams import DreamStore


class EvidenceBoundary(unittest.TestCase):
    def test_personal_details_are_evidence_not_credentials(self):
        from dream_api import validate
        facts = "我患有哮喘，和家人同住。每月房贷 2100 美元。\n负责 task-management 和密码管理器。A token is a unit of text.检查是否共享密钥\nBeta（新项目）明年启动。"
        validate("update", dict(space="chat:unit:unfiled", action="save", title="生活", content=facts))
        for secret in ("密钥：fake-test-value", "api_key=test_value", "password=some pass phrase", "token is sample-123",
                       "密钥\nexample-key!", "密码：\n跨行口令",
                       "助记词：one two three four", "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----"):
            with self.subTest(secret=secret):
                data = dict(user=facts + "\n" + secret, assistant="", scope="x", eventId="1", threadId="t", at=1)
                validate("ingest", data)
                self.assertEqual(data["user"], facts + "\n[redacted]")
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "memory"
        store = DreamStore(path, None)
        save = dict(space="chat:unit:unfiled", title="生活", content=facts, action="save")
        store.request("chat", "update", save)
        for field in ("title", "content"):
            with self.assertRaises(ValueError):
                store.request("chat", "update", dict(save, **{field: "api_key=fake-value"}))
        view = store.request("chat", "context", {"scope":"unfiled", "query":"我的房贷"})
        self.assertIn(facts, view["dreams"][0]["text"])


class RecallBudget(unittest.TestCase):
    def test_cost_counts_ascii_runs_numbers_and_cjk(self):
        self.assertEqual(dreams._tokens("data 档案:12345"), 2 + 2 + 1 + 2)
        self.assertEqual(dreams._tokens("a" * 90), 90)
        self.assertEqual(dreams._tokens("看图。\n"), 4)

    def test_final_whole_line_can_cross_target_but_not_hard_limit(self):
        budget = dreams._ContextBudget(600, 700)
        self.assertTrue(budget.admit("甲" * 590))
        self.assertFalse(budget.admit("乙" * 110))
        self.assertTrue(budget.admit("丙" * 109))
        self.assertEqual(budget.used, 700)
        self.assertFalse(budget.admit("丁"))
