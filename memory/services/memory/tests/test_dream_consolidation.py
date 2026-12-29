"""Current evidence, origin boundaries, and cost of repeated Dream updates."""
import tempfile
import unittest
from pathlib import Path

from dreams import DAY, DreamStore, _previous


class Consolidation(unittest.TestCase):
    def setUp(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "store.db"
        self.calls = []
        self.store = DreamStore(path, self.organize)
        self.unit = "chat:unit:unfiled"
        self.day = 1

    def add(self, user, *, thread="private-team", branch="private-branch", scope="unfiled", seq=1):
        self.store.request("chat", "ingest", dict(scope=scope, user=user, assistant="", at=self.day*DAY+seq,
                           threadId=thread, branchId=branch, eventId=f"{self.day}:{seq}",
                           messageId=self.day*100+seq))

    def organize(self, system, payload):
        self.calls.append(payload)
        if payload["space"] == "chat:global":
            return {"select": ["1"]}
        return {"items": [dict(key="展厅入场", kind=self.kind, topic="项目", text=self.text,
                              quotes=[self.text], refs=["1"], append=self.extend)],
                "ignored": [c["ref"] for c in payload["changes"][1:]]}

    def finish(self, text, kind="state", extend=False):
        self.text, self.kind, self.extend = text, kind, extend
        self.day += 1
        self.assertEqual(self.store.run_due(self.day*DAY), 0)

    def test_batch_groups_separate_branches_without_publishing_identifiers(self):
        self.add("北馆展台在一楼。")
        self.add("它有四个展位。", seq=2)
        self.add("它有三个展位。", branch="other-branch", seq=3)
        self.add("它有七个展位。", thread="other-team", seq=4)
        self.finish("北馆展台在一楼。")
        local, global_call = self.calls
        self.assertEqual([c["group"] for c in local["changes"]], [1, 1, 2, 3])
        self.assertNotIn("private-", str(self.calls))
        self.assertEqual(set(global_call["changes"][0]), {"ref", "key", "kind", "text", "inbox"})

    def test_collision_retains_timing_and_marks_only_the_inbox(self):
        self.add("东馆试点。")
        self.add("西馆试点。", seq=2, thread="project", scope="studio")
        self.text, self.kind, self.extend = "东馆试点。", "state", False
        def generate(system, payload):
            self.text = payload["changes"][0].get("user", "")
            return self.organize(system, payload)
        self.store.generate = generate
        self.assertEqual(self.store.run_due(2*DAY), 0)
        first, second = self.calls[-1]["changes"]
        self.assertTrue(first["inbox"])
        self.assertNotIn("inbox", second)
        self.assertLess(first["at"], second["at"])

    def test_background_does_not_scale_with_corpus_and_still_keeps_corrections(self):
        rows = [dict(id=i, kind="fact", topic="站点", at=i, manual=False,
                     key=f"班组{i}", text=f"北馆场次由班组{i}负责") for i in range(90)]
        rows[0].update(key="开放日期", text="周三开放")
        change = dict(at=DAY, user="开放日期改为周六。", assistant="")
        prior = _previous(rows, [change], compact=True)
        self.assertEqual(prior[0]["key"], "开放日期")
        self.assertLessEqual(len(prior), 3)
        self.assertGreater(len(_previous(rows, [change])), len(prior))

    def test_reaffirmed_condition_keeps_citations_without_growth_or_election(self):
        for i, text in enumerate(("展厅入口在东侧。", "需要带证件。", "需要带证件。", "还需要带邀请函。")):
            self.add(text)
            self.finish(text, extend=i > 0)
        self.assertEqual(sum(p["space"]=="chat:global" for p in self.calls), 1)
        for space in (self.unit, "chat:global"):
            item, = self.store.request("chat", "list", dict(space=space, page=1, query=""))["items"]
            self.assertEqual(item["title"], "展厅入口在东侧。 需要带证件。 还需要带邀请函。")
            self.assertEqual(len(item["sources"]), 4)
        self.store.request("chat", "update", dict(space="chat:global", key="展厅入场", action="forget"))
        self.assertFalse(self.store.request("chat", "search", dict(scope="unfiled", query="证件"))["items"])

    def test_private_open_is_not_a_global_election(self):
        self.add("展厅预订还待确认。")
        self.finish("展厅预订还待确认。", kind="open")
        self.assertEqual([p["space"] for p in self.calls], [self.unit])
        self.assertFalse(self.store.request("chat", "context", dict(scope="unfiled"))["dreams"])
