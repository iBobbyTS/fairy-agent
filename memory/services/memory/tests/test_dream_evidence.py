"""Keep evidence attribution separate from content and from revocable message locations."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock

import dreams
from dreams import DAY, DreamStore


class ChatEvidence(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "evidence.sqlite"
        self.store = DreamStore(self.path, self.generate)
        self.unit = "chat:unit:unfiled"
        self.turn = 0

    def generate(self, _, payload):
        if payload["space"] == self.unit:
            self.previous = payload["previous"]
            return {"items": [self.item]}
        return {"select": [c["ref"] for c in payload["changes"]]}

    def record(self, user, assistant, quotes, text, **fields):
        self.turn += 1
        self.item = dict(key="河港工作坊", text=text, topic="项目", kind="state",
                         refs=["1"]*len(quotes), quotes=quotes, **fields)
        self.store.request("chat", "ingest", dict(threadId="workshop", branchId="east",
                           messageId=self.turn, eventId=str(self.turn), at=self.turn*DAY+10,
                           user=user, assistant=assistant, scope="unfiled"))
        self.assertEqual(self.store.run_due((self.turn+1)*DAY), 0)

    def view(self):
        result = self.store.request("chat", "context", dict(scope="unfiled", query="河港工作坊"))
        item, = result["dreams"]
        self.assertEqual(item["id"], "chat:global")
        return item["text"]

    def test_same_turn_cannot_turn_a_request_into_an_assistant_report(self):
        self.record("请排版河港工作坊手册，附录还差半页", "稍后检查", ["手册", "还差半页"],
                    "河港工作坊手册的附录还差半页。")
        view = self.view()
        self.assertIn("用户消息摘要", view)
        self.assertNotIn("助手", view)
        self.assertNotIn("请排版", view)
        self.assertNotIn("workshop", view)
        self.record("格式呢？", "河港工作坊手册已排版", ["已排版"], "任务结果：河港工作坊手册已排版。")
        self.store = DreamStore(self.path, self.generate)
        self.assertIn("助手消息摘要", self.view())
        self.assertNotIn("用户消息", self.view())
        self.assertNotIn("还差半页", self.view())
        item, = self.store.request("chat", "search", dict(scope="unfiled", query="手册"))["items"]
        self.assertIn("助手消息摘要", item["basis"])
        self.assertEqual([r["messageId"] for r in item["sources"]], [2])
        self.store.request("chat", "move", dict(threadId="workshop", scope="arts"))
        moved = self.store.request("chat", "search", dict(scope="arts", query="手册"))["items"]
        self.assertTrue(any(r["space"]=="chat:unit:arts" and r["basis"]==item["basis"] for r in moved))

    def test_cross_chat_agreement_is_not_identity_proof(self):
        self.record("河港工作坊有三个座位", "", ["三个座位"], "河港工作坊有三个座位。")
        self.assertNotIn("跨会话", self.view())
        self.store.request("chat", "ingest", dict(threadId="annex", branchId="west", messageId=5,
                           eventId="other", at=3*DAY+10, user="河港工作坊有三个座位",
                           assistant="", scope="unfiled"))
        self.assertEqual(self.store.run_due(4*DAY), 0)
        self.assertIn("跨会话归纳，核对主体和适用范围", self.view())
        self.assertNotIn("annex", self.view())
        self.store.request("chat", "detach", dict(threadId="annex"))
        self.assertNotIn("跨会话", self.view())

    def test_addition_mixed_speakers_then_manual_and_forget(self):
        self.record("哪里有余位？", "河港工作坊尚有余位。", ["尚有余位"], "河港工作坊尚有余位。")
        self.record("我只参加早场。", "收到", ["只参加早场"], "我只参加早场。", append=True)
        text = self.view()
        self.assertIn("对话摘要", text)
        self.assertNotIn("用户消息摘要", text)
        self.assertIn("1970-01-02至1970-01-03 UTC", text)
        self.assertIn("尚有余位。 我只参加早场。", text)
        self.assertEqual(self.previous, [{"kind":"state", "key":"河港工作坊", "text":"河港工作坊尚有余位。"}])
        self.store.request("chat", "update", dict(space="chat:global", key="河港工作坊", action="save",
                           text="河港工作坊已取消。"))
        self.assertNotIn("摘要", self.view())
        self.store.request("chat", "update", dict(space="chat:global", key="河港工作坊", action="forget"))
        with self.store._db() as db:
            self.assertFalse(db.execute("SELECT 1 FROM sources").fetchall())

    def test_quoted_on_both_sides_or_in_legacy_rows_is_not_exclusively_a_user_statement(self):
        self.record("河港工作坊开门？", "河港工作坊暂停开放。", ["河港工作坊"], "河港工作坊开放情况待定。")
        self.assertIn("对话摘要", self.view())
        self.record("改成上午", "河港工作坊只能下午开放", ["改成上午", "只能下午开放"], "河港工作坊时段待协调。")
        self.assertIn("对话摘要", self.view())
        with self.store._db(write=True) as db:
            db.execute("ALTER TABLE sources DROP COLUMN speaker")
        self.store = DreamStore(self.path, self.generate)
        self.assertIn("对话摘要", self.view())
        self.assertNotIn("用户消息", self.view())

    def test_no_inbox_neighbor_query_even_when_crowded_but_keep_background_and_project_lookup(self):
        rows = [dict(id=str(i), key=f"库房{i}", text=f"库房{i}大门登记", topic="物流", kind="state",
                     manual=False, at=1) for i in range(36)]
        engine = Mock()
        engine.neighbors.return_value = {}
        changes = [dict(at=DAY, user="库房29另装门禁", assistant="")]
        inbox = dreams._previous(rows, changes, engine, compact=True, continuing={"29"})
        self.assertEqual(inbox[0]["key"], "库房29")
        engine.neighbors.assert_not_called()
        self.assertTrue(dreams._previous(rows, [dict(at=DAY,user="风速")], engine, compact=True))
        engine.neighbors.assert_not_called()
        dreams._previous(rows, changes, engine)
        engine.neighbors.assert_called_once()


class PrivateMemory(unittest.TestCase):
    def test_personal_details_are_evidence_not_credentials(self):
        from dream_api import validate
        facts = "我患有哮喘，和家人同住。每月房贷 2100 美元。\n负责 task-management 和密码管理器。A token is a unit of text.检查是否共享密钥\nBeta（新项目）明年启动。"
        validate("update", dict(space="chat:unit:unfiled", action="save", key="生活", text=facts))
        for secret in ("密钥：fake-test-value", "api_key=test_value", "password=some pass phrase", "token is sample-123",
                       "密钥\nexample-key!", "密码：\n跨行口令",
                       "助记词：one two three four", "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----"):
            with self.subTest(secret=secret):
                data = dict(user=facts + "\n" + secret, assistant="", scope="x", eventId="1", threadId="t", at=1)
                validate("ingest", data)
                self.assertEqual(data["user"], facts + "\n[redacted]")
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "memory"
        store = DreamStore(path, None)
        save = dict(space="chat:unit:unfiled", key="生活", text=facts, action="save")
        store.request("chat", "update", save)
        for field in ("key", "text"):
            with self.assertRaises(ValueError):
                store.request("chat", "update", dict(save, **{field: "api_key=fake-value"}))
        view = store.request("chat", "context", {"scope":"unfiled", "query":"我的房贷"})
        self.assertIn(facts, view["dreams"][0]["text"])

    def test_organizer_soft_goals_do_not_replace_validation(self):
        self.assertIn("350", dreams.UNIT_SYSTEM)
        self.assertIn("30 字", dreams.UNIT_SYSTEM)
        items = [dict(key=str(i), refs=["1"], text="甲") for i in range(33)]
        changes = [dict(ref="1", user="甲", assistant="")]
        self.assertEqual(len(list(dreams._validate_output({"items": items[:32]}, changes, True))), 32)
        with self.assertRaises(ValueError):
            list(dreams._validate_output({"items": items}, changes, True))
        source = dict(user="甲" * 501, assistant="", ref="1")
        item = dict(key="记录", topic="乙" * 48, text="甲" * 500, refs=["1"])
        def result(**changes):
            return list(dreams._validate_output({"items": [dict(item, **changes)]}, [source], True))
        self.assertEqual(result()[0][1], item["text"])
        for changes in (dict(text=source["user"]), dict(topic="乙" * 49),
                        dict(key="密钥：secret-test"), dict(text="password=example", quotes=["甲"])):
            with self.assertRaises(ValueError):
                result(**changes)
        with self.assertRaises(ValueError):
            dreams._extended("甲" * 499, "乙")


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

    def test_english_context_can_exceed_old_character_cap_without_splitting(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "memory"
        store = DreamStore(path, None)
        expected = []
        for i in range(7):
            line = str(i) + ": " + "the blue sea " * 68 + "end"
            store.request("chat", "update", dict(space="chat:unit:unfiled", key=str(i), text=line, action="save"))
            expected.insert(0, line)
        view, = store.request("chat", "context", {"scope": "unfiled"})["dreams"]
        self.assertEqual(view["text"].splitlines(), expected[:6])
        self.assertGreater(dreams._tokens(view["text"]), 1300)
        self.assertLessEqual(dreams._tokens(view["text"]), 1400)
