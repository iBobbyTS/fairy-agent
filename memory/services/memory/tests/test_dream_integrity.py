"""Notebook wire format, stable prefixes and narrow validation boundaries."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from dream_api import DreamModel, CodexDreamModel, DreamAPI
from dreams import DreamStore, DAY


class NotebookContract(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.calls = []
        self.store = DreamStore(root / "topics", self.generate)

    def send(self, n, query):
        self.store.request("chat", "ingest", dict(scope="group-private", threadId="private-key", eventId=str(n),
                           conversationTitle="旅行", user=query, assistant="可以考虑。", at=n * DAY))

    def generate(self, system, payload):
        self.calls.append((system, payload))
        if "notebooks" in payload:
            return {"items": {}}
        return {"items": {"main": "正在考虑夏天去海边。"}}

    def test_no_evidence_tables_or_fact_extraction_gates(self):
        self.send(1, "假如我想去海边呢？")
        self.send(2, "海边适合什么季节？")
        self.assertEqual(self.store.run_due(3 * DAY), 0)
        (_, local), (_, public) = self.calls
        self.assertEqual(list(local), ["previous", "conversations"])
        self.assertEqual(local["previous"], {"main":""})
        self.assertEqual(len(local["conversations"][0]["旅行"]), 2)
        self.assertEqual(public, {"previous": {"main":""}, "notebooks":[{"main":"正在考虑夏天去海边。"}]})
        with self.store._db() as db:
            names = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            self.assertTrue(names.isdisjoint({"sources", "edges", "boundaries", "retired_values"}))
            self.assertEqual(db.execute("SELECT count(*) FROM pending").fetchone()[0], 0)

    def test_a_concurrent_edit_does_not_reject_an_approved_notebook_delta(self):
        self.send(1, "我想去海边")
        def generate(system, payload):
            if "conversations" in payload:
                self.store.request("chat", "update", dict(space="chat:unit:group-private", title="摄影",
                                                         content="长焦", action="save"))
            return self.generate(system, payload)
        self.store.generate = generate
        self.assertEqual(self.store.run_due(2 * DAY), 0)
        pages = self.store.request("chat", "list", dict(space="chat:unit:group-private", query=""))["items"]
        self.assertEqual({p["title"] for p in pages}, {"main", "摄影"})

    def test_wire_prefix_constant_before_day_and_conversations(self):
        system_calls = []
        for n in (1, 2):
            self.send(n, "第%d天" % n)
            self.assertEqual(self.store.run_due((n+1)*DAY), 0)
        model = DreamModel("https://example.invalid/chat", "deepseek-flash", "key")
        codex = CodexDreamModel("test", "high", dict(type="oauth",access="mock", accountId="test", expires=2**48))
        for system, payload in self.calls:
            if "conversations" not in payload:
                continue
            self.assertNotIn("group-private", system + str(payload))
            self.assertNotIn("private-key", str(payload))
            system_calls.append(system)
            for generate, field, role in ((model,"messages","system"), (codex,"input","developer")):
                with patch("dream_api.build_opener") as factory:
                    op = factory.return_value.open
                    op.side_effect = TimeoutError
                    with self.assertRaises(TimeoutError):
                        generate(system, payload)
                    messages = json.loads(op.call_args.args[0].data)[field]
                    self.assertEqual(messages[0], {"role": role, "content": system})
                    self.assertEqual(messages[1]["role"], "user")
                    self.assertEqual(list(json.loads(messages[1]["content"])), ["previous", "date", "conversations"])
        self.assertEqual(len(system_calls), 2)
        self.assertEqual(system_calls[0], system_calls[1])

    def test_summary_uses_plain_prose_not_a_space_or_task_object(self):
        api = DreamAPI(self.store, {"chat": "x"*32})
        self.store.generate = lambda prompt, data: {"summary": data}
        self.assertEqual(api.summarize("原始回答"), {"summary":"原始回答"})
