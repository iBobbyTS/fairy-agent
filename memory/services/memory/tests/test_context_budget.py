"""Use the shipping tokenizer and model envelope, not estimated tokens per row."""
import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from dream_api import DreamModel, ProjectionDreamModel
from dream_tokens import count
from dreams import DreamStore, FRAME_TOKENS


def cost(system, payload):
    body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    return count(system) + count(body) + FRAME_TOKENS


class Budget(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.start = int(datetime(2026, 12, 20, 10).timestamp()) * 1000
        self.end = int(datetime(2026, 12, 22).timestamp()) * 1000
        self.calls = []
        self.window = 1_000_000
        self.store = DreamStore(self.folder / "notes", self.record, window=lambda: self.window)

    def record(self, system, payload):
        self.assertLessEqual(cost(system, payload), self.window * 4 // 5)
        self.calls.append((system, payload))
        return dict(items={})

    def ingest(self, n, text="中文、漢字 🌤 123, "):
        self.store.request("chat", "ingest", dict(eventId=str(n), threadId="one", branchId="main",
                           conversationTitle="测试", scope="sample", at=self.start + n*60000, user=str(n) + text,
                           assistant="完成了安全审查，尚未上线。"))

    def test_one_large_day_no_count_or_character_cutoff_and_human_local_dates(self):
        for n in range(140):
            self.ingest(n, "文档内容" * 70)
        self.ingest(1440)
        self.assertEqual(self.store.run_due(self.end), 0)
        (system, payload), = self.calls
        self.assertIn("个人长期笔记", system)
        self.assertIn("不授予", system)
        self.assertEqual(set(payload), {"previous", "conversations"})
        rows = payload["conversations"][0]["测试"]
        self.assertEqual(len(rows), 141)
        self.assertEqual([rows[i][0] for i in (0, 1, -1)], ["2026-12-20 10:00", "2026-12-20 10:01", "2026-12-21 10:00"])
        self.assertEqual(rows[0][2], "完成了安全审查，尚未上线。")

    def test_eighty_percent_includes_policy_prior_state_and_serialized_evidence(self):
        self.store.request("chat", "preferences", dict(content="不要记流水账" * 60, revision=0))
        self.store.request("chat", "update", dict(space="chat:unit:sample", title="摄影", action="save", content="镜头" * 150))
        self.window = 3500
        for n in range(83):
            self.ingest(n, ("数值:42 🌙" + chr(10) + chr(34)) * 20)
        self.assertEqual(self.store.run_due(self.end), 0)
        calls = [(s, p) for s, p in self.calls if "conversations" in p]
        self.assertGreater(len(calls), 1)
        self.assertEqual([int(r[1].split("数")[0]) for _, p in calls
                          for r in p["conversations"][0]["测试"]], list(range(83)))
        for (system, batch), (_, following) in zip(calls, calls[1:]):
            self.assertEqual(batch["previous"], {"main": "", "摄影": "镜头" * 150})
            self.assertIn("不要记流水账" * 60, system)
            rows = batch["conversations"][0]["测试"]
            extra = following["conversations"][0]["测试"][0]
            longer = dict(batch, conversations=[{"测试": rows + [extra]}])
            self.assertGreater(cost(system, longer), self.window * 4 // 5)

    def test_oversize_keeps_pending_until_the_window_allows_it(self):
        self.ingest(1, "甲" * 8000)
        self.window = 2000
        self.assertEqual(self.store.run_due(self.end), 1)
        self.assertEqual(self.calls, [])
        self.window = 32768
        self.assertEqual(self.store.run_due(self.end), 0)
        self.assertEqual(self.calls[0][1]["conversations"][0]["测试"][0][1], "1" + "甲" * 8000)

    def test_global_rollup_also_uses_the_projected_window(self):
        for n in range(75):
            self.store.request("chat", "update", dict(space="chat:unit:"+str(n), action="save",
                               title="主题", content="第" + str(n) + "组" + "活动" * 160))
        self.window = 32768
        self.assertEqual(self.store.run_due(self.end, force=True), 0)
        (_, request), = self.calls
        self.assertEqual(set(request), {"previous", "notebooks"})
        self.assertEqual(len(request["notebooks"]), 75)
        self.assertTrue(all(set(row) == {"主题"} for row in request["notebooks"]))

    def test_projection_shrinks_before_dispatch_and_summary_uses_same_guard(self):
        path = self.folder / "route.json"
        config = dict(revision="a", url="https://test.invalid/", apiKey="test", model="test", contextWindow=8192)
        path.write_text(json.dumps(config))
        projected = ProjectionDreamModel(path)
        self.assertEqual(projected.context_window, 8192)
        path.write_text(json.dumps(dict(config, contextWindow=128)))
        with patch("dream_api.build_opener") as transport:
            with self.assertRaisesRegex(RuntimeError, "budget"):
                projected("甲" * 150, {"space":"chat:global"})
            model = DreamModel(config["url"], "test", "test", context_window=128)
            with self.assertRaisesRegex(RuntimeError, "budget"):
                model("summary", {"space":"chat:summary", "answer":"甲" * 100})
            transport.assert_not_called()
