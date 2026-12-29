"""Observable contracts for recursive state, authority and query-specific views."""
import json
import os
import sqlite3
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import dream_api
from dreams import DAY, DreamStore


class RecursiveDreamTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(time.tzset)
        self.enterContext(patch.dict(os.environ, TZ="UTC0"))
        time.tzset()
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "state.db"
        self.calls = []
        self.store = DreamStore(self.path, self.generate)
        self.seq = 0

    def generate(self, system, payload):
        self.calls.append(payload)
        if ":unit:" not in payload["space"]:
            return {"select": [c["ref"] for c in payload["changes"]]}
        items = []
        for c in payload["changes"]:
            kind, topic, key, text, *old = c["user"].split("|")
            items.append(dict(key=key, topic=topic, kind=kind, text=text, quotes=[text],
                              refs=[c["ref"]], replaces=old))
        return {"items": items}

    def rpc(self, op, **data):
        dream_api.validate(op, data)
        return self.store.request("chat", op, data)

    def add(self, line, day=1, thread="origin"):
        self.seq += 1
        self.rpc("ingest", user=line, assistant="", eventId=str(self.seq), messageId=self.seq,
                 threadId=thread, branchId="main", at=(day-1)*DAY+self.seq, scope="group")

    def view(self, query=None):
        options = {} if query is None else dict(query=query)
        return self.rpc("context", scope="group", **options)["dreams"]

    def test_recursive_correction_on_day_seventeen_with_a_silent_gap(self):
        self.add("core|语言|locale|书面答复用西班牙语")
        self.add("open|周报|draft|待定周报提交日")
        self.add("decision|周报|deadline|周三提交周报")
        self.assertEqual(self.store.run_due(DAY), 0)
        first = self.view("周报时间")
        self.assertEqual(len(first), 2)
        self.add("decision|周报|deadline|周五提交周报|draft", 17, "correction")
        self.assertEqual(self.store.run_due(15*DAY), 0)
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.view("周报时间"), first)
        self.store = DreamStore(self.path, self.generate)
        self.assertEqual(self.store.run_due(17*DAY), 0)
        previous = self.calls[2]["previous"]
        self.assertEqual({r["kind"] for r in previous}, {"core", "open", "decision"})
        for old, new in zip(first, self.view("周报时间"), strict=True):
            self.assertIn("周三", old["text"])
            self.assertNotIn("周五", old["text"])
            self.assertNotEqual(old["version"], new["version"])
            self.assertNotIn("周三", new["text"])
            self.assertNotIn("待定", new["text"])
            self.assertIn("【周报·决定】周五", new["text"])
            self.assertIn("西班牙语", new["text"])
        for row in self.rpc("search", query="周报", scope="group")["items"]:
            self.assertEqual([s["threadId"] for s in row["sources"]], ["correction"])

    def test_new_query_changes_selection_without_a_write_and_keeps_core(self):
        self.add("core|格式|style|金额一律附币种")
        self.add("state|性能|issue|登入响应时间较长" + "。" * 110)
        for i in range(45):
            self.add(f"state|行程{i}|route{i}|站点{i}" + "等" * 90)
        self.assertEqual(self.store.run_due(DAY), 0)
        baseline, relevant = self.view(), self.view("登录延迟")
        self.assertEqual(relevant, self.view("登录延迟"))
        for default, selected in zip(baseline, relevant, strict=True):
            self.assertNotIn("登入", default["text"])
            self.assertIn("登入", selected["text"])
            self.assertTrue(selected["text"].startswith("【格式·核心】金额一律附币种"))
            self.assertLessEqual(len(selected["text"]), 1400 if "global" in selected["id"] else 3000)
            self.assertLess(selected["version"], 2**53)
        self.assertNotEqual([r["version"] for r in relevant], [r["version"] for r in self.view("行程")])
        self.assertEqual(self.store.request("code", "context", {"scope":"group", "query":"登录"}), {"dreams":[]})
        with self.assertRaises(ValueError):
            self.view("字" * 801)

    def test_daily_sample_is_bounded_without_losing_long_tail_corrections(self):
        self.add("core|单位|measure|距离按米标注")
        self.add("state|出行|ferry|北湾码头停运")
        for day in range(1, 11):
            for i in range(23):
                self.add(f"state|旅行{i}|town{day}-{i}|路线{day}-{i}" + '"路' * 30, day)
            self.assertEqual(self.store.run_due(day * DAY), 0)
        with closing(sqlite3.connect(self.path)) as db:
            rows = db.execute("SELECT space, count(*), sum(length(text)) FROM facts GROUP BY space").fetchall()
            self.assertEqual(len(rows), 2)
            self.assertTrue(all(n == 232 and size > 8000 for _, n, size in rows))
            self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())
        for payload in self.calls:
            self.assertLessEqual(len(payload["previous"]), 48)
            self.assertLessEqual(len(json.dumps(payload["previous"], ensure_ascii=False)), 4800)
            self.assertLessEqual(len(payload.get("topics", [])), 12)
        self.assertEqual(len(self.calls[-2]["topics"]), 12)
        self.assertEqual(len(self.rpc("search", scope="group", query="北湾码头停运")["items"]), 2)
        self.store = DreamStore(self.path, self.generate)
        self.add("decision|出行|port|北湾码头复航|ferry", 400, "correction")
        self.assertEqual(self.store.run_due(400 * DAY), 0)
        self.assertIn("ferry", {r["key"] for r in self.calls[-2]["previous"]})
        self.assertFalse(self.rpc("search", scope="group", query="停运")["items"])
        corrected = self.rpc("search", scope="group", query="复航")["items"]
        self.assertEqual(len(corrected), 2)
        for item in corrected:
            self.assertEqual([r["threadId"] for r in item["sources"]], ["correction"])
        self.rpc("update", action="forget", space="chat:global", key="port")
        self.assertFalse(self.rpc("search", scope="group", query="北湾码头")["items"])

    def test_retention_distinguishes_stable_profile_progress_and_open_tasks(self):
        self.add("fact|背景|city|住在海边")
        self.add("preference|沟通|style|技术文档附索引")
        self.add("state|项目|release|正在验收")
        self.add("open|日程|mail|待寄信")
        self.assertEqual(self.store.run_due(DAY), 0)
        self.add("decision|食品|tea|购入绿茶", 21)
        self.assertEqual(self.store.run_due(21 * DAY), 0)
        self.assertEqual({r["kind"] for r in self.calls[-2]["previous"]}, {"fact", "preference", "state"})
        self.add("open|沟通|style|本次临时省略索引", 100)
        self.add("open|背景|tour|明天出差|city", 100)
        self.assertEqual(self.store.run_due(100 * DAY), 0)
        # Both temporary overrides are ignored, so no rollup should be scheduled.
        self.assertEqual(self.calls[-1]["space"], "chat:unit:group")
        self.assertEqual({r["kind"] for r in self.calls[-1]["previous"]}, {"fact", "preference", "decision"})
        for text in ("住在海边", "技术文档附索引", "正在验收", "待寄信"):
            self.assertEqual(len(self.rpc("search", scope="group", query=text)["items"]), 2)

    def test_preferences_require_user_evidence_but_accept_a_confirmed_choice(self):
        self.rpc("ingest", user="列下备选", assistant="一用蓝色，二用绿色", eventId="a", messageId=1,
                 threadId="origin", branchId="main", at=1, scope="group")
        self.rpc("ingest", user="以后选二", assistant="好", eventId="b", messageId=2,
                 threadId="origin", branchId="main", at=2, scope="group")
        items = [dict(key="palette", kind="core", topic="配色", text="用绿色", refs=["1", "2"],
                      quotes=["二用绿色", "以后选二"]),
                 dict(key="alternative", kind="preference", topic="配色", text="用蓝色", refs=["1"])]
        self.store.generate = lambda s, p: ({"items": items} if ":unit:" in p["space"] else {"select": ["1"]})
        self.assertEqual(self.store.run_due(DAY), 0)
        self.rpc("ingest", user="现在呢", assistant="可以用蓝色", eventId="c", messageId=3,
                 threadId="origin", branchId="main", at=DAY+3, scope="group")
        items = [dict(key="suggestion", text="用蓝色", refs=["1"], replaces=["palette"])]
        self.assertEqual(self.store.run_due(2 * DAY), 0)
        self.assertFalse(self.rpc("search", scope="group", query="用蓝色")["items"])
        rows = self.rpc("search", scope="group", query="用绿色")["items"]
        self.assertEqual(len(rows), 2)
        for row in rows:
            self.assertEqual([s["messageId"] for s in row["sources"]], [2, 1])

    def test_background_samples_across_topics_instead_of_only_recent_activity(self):
        self.add("state|作品|painting|油画晾干中")
        for i in range(56):
            self.add(f"state|工作|report{i}|报告待审{i}")
        self.assertEqual(self.store.run_due(DAY), 0)
        self.add("decision|日程|calendar|星期三开会", 2)
        self.assertEqual(self.store.run_due(2 * DAY), 0)
        previous = self.calls[-2]["previous"]
        self.assertEqual({row["topic"] for row in previous}, {"作品", "工作"})
        self.assertLess(len(previous), 57)

    def test_close_requires_current_open_key_and_quotes_then_rejects_late_replay(self):
        self.add("fact|背景|locale|来自山区")
        self.add("open|旅行|ticket|待订车票")
        self.assertEqual(self.store.run_due(DAY), 0)
        self.add("已订车票", 3)
        close = dict(key="locale", refs=["1"], quotes=["已订车票"])
        self.store.generate = lambda s, p: {"items": [], "close": [close]}
        self.assertEqual(self.store.run_due(3 * DAY), 1)
        close.update(key="ticket", quotes=["已订机票"])
        self.assertEqual(self.store.run_due(3 * DAY), 1)
        self.assertEqual(len(self.rpc("search", scope="group", query="待订车票")["items"]), 2)
        close.update(quotes=["已订车票"])
        self.assertEqual(self.store.run_due(3 * DAY), 0)
        self.store = DreamStore(self.path, self.generate)
        self.add("open|旅行|ticket|尚未买票", 2)
        self.assertEqual(self.store.run_due(4 * DAY), 0)
        self.assertFalse(self.rpc("search", scope="group", query="ticket")["items"])
        self.add("open|旅行|ticket|另订返程票", 5)
        self.assertEqual(self.store.run_due(5 * DAY), 0)
        self.assertEqual(len(self.rpc("search", scope="group", query="另订返程票")["items"]), 2)

    def test_duplicate_alias_merge_does_not_block_the_surviving_text(self):
        self.add("state|行程|old|周一出发", 2)
        self.assertEqual(self.store.run_due(2 * DAY), 0)
        self.add("state|行程|earlier|周二出发|old", 1)
        self.assertEqual(self.store.run_due(3 * DAY), 0)
        self.assertFalse(self.rpc("search", scope="group", query="周二出发")["items"])
        self.add("decision|出行|start|周一出发|old", 4)
        self.assertEqual(self.store.run_due(4 * DAY), 0)
        rows = self.rpc("search", scope="group", query="周一出发")["items"]
        self.assertEqual([r["key"] for r in rows], ["start", "start"])
        self.add("fact|日程|start|周一出发", 5)
        self.assertEqual(self.store.run_due(5 * DAY), 0)
        for space in ("chat:global", "chat:unit:group"):
            row, = self.rpc("list", space=space, query="周一出发", page=1)["items"]
            self.assertEqual((row["topic"], row["kind"]), ("日程", "fact"))
            self.assertEqual([r["messageId"] for r in row["sources"]], [4, 3])

    def test_upgrade_keeps_prior_rows_and_ownership_through_compaction(self):
        # The pre-structure schema may contain more rows than fit into a single active state.
        legacy = self.path.with_name("pre-structure.db")
        with closing(sqlite3.connect(legacy)) as db, db:
            db.executescript("""
                PRAGMA user_version=1;
                CREATE TABLE facts(id TEXT PRIMARY KEY, space TEXT, key TEXT, normalized TEXT, text TEXT,
                    at INTEGER, manual INTEGER DEFAULT 0, muted INTEGER DEFAULT 0, independent INTEGER DEFAULT 0,
                    UNIQUE(space, normalized));
                CREATE TABLE spaces(id TEXT PRIMARY KEY, version INTEGER DEFAULT 0, revision INTEGER DEFAULT 0, day INTEGER);
                INSERT INTO spaces VALUES ('chat:unit:group', 1, 0, 0);
            """)
            db.executemany("INSERT INTO facts VALUES (?,?,?,?,?,?,0,0,1)",
                           ((str(i), "chat:unit:group", f"k{i}", f"k{i}", f"old-{i}-value", i) for i in range(180)))
        self.store = DreamStore(legacy, self.generate)
        self.add("decision|部署|rollout|等待审核")
        self.assertEqual(self.store.run_due(DAY), 0)
        self.store = DreamStore(legacy, self.generate)
        row, = self.rpc("search", query="old-0-value", scope="group")["items"]
        self.assertEqual(row["id"], "0")
        self.assertEqual(self.rpc("search", query="old-0-value", scope="other")["items"], [])
        self.assertTrue(any("等待审核" in item["text"] for item in self.view("部署")))
        with closing(sqlite3.connect(legacy)) as db:
            self.assertEqual(db.execute("SELECT sum(legacy),count(*) FROM facts").fetchone(), (180,182))

    def test_unrelated_open_tasks_do_not_pad_a_specific_or_ambiguous_view(self):
        self.add("core|单位|unit|距离使用千米")
        self.add("open|旧采购|order|待核对车票")
        self.add("state|办公|desktop|桌面高度固定")
        self.add("decision|旅行|route|旅行选择铁路")
        self.add("state|音乐|instrument|乐器正在维修")
        self.assertEqual(self.store.run_due(DAY),0)
        for item in self.view("旅行路线"):
            self.assertIn("铁路",item["text"])
            self.assertIn("千米",item["text"])
            self.assertNotIn("车票",item["text"])
            self.assertNotIn("维修",item["text"])
        for item in self.view("怎么办"):
            self.assertNotIn("车票",item["text"])
            self.assertNotIn("桌面",item["text"])
            self.assertIn("千米",item["text"])
        self.assertIn("车票", self.view("采购")[0]["text"])
        self.assertIn("车票", self.view()[0]["text"])

    def test_query_is_ephemeral_and_redacted_before_scoring(self):
        self.add("state|旅行|place|临时车站")
        self.assertEqual(self.store.run_due(DAY), 0)
        marker = "旅行 never-store-this-question"
        request = dict(scope="group", query=marker+"\npassword=sensitive-value")
        dream_api.validate("context",request)
        self.assertNotIn("sensitive-value", request["query"])
        before = self.path.read_bytes()
        self.assertTrue(self.store.request("chat","context",request)["dreams"])
        self.assertEqual(before,self.path.read_bytes())
        self.assertNotIn(marker,str(self.calls))
        with self.assertRaises(ValueError):
            dream_api.validate("context",dict(request,space="code:global"))

    def test_metadata_and_removal_survive_aggregate_edit_reopen_and_route_change(self):
        self.add("decision|通勤|travel|步行")
        self.assertEqual(self.store.run_due(DAY), 0)
        unit = "chat:unit:group"
        self.rpc("update", action="save", space="chat:global", key="travel", text="坐火车")
        for space in (unit, "chat:global"):
            row, = self.rpc("list", space=space, query="通勤", page=1)["items"]
            self.assertEqual((row["topic"],row["kind"],row["title"]), ("通勤", "decision", "坐火车"))
        self.rpc("update", action="mute", space=unit, key="travel")
        self.assertEqual(self.view("通勤"), [])
        self.rpc("update", action="unmute", space=unit, key="travel")
        self.rpc("move", threadId="origin", scope="new")
        self.assertEqual(self.view("通勤"), [])
        row, = self.rpc("context", scope="new", query="通勤")["dreams"]
        self.assertIn("【通勤·决定】坐火车", row["text"])
        self.rpc("update", action="forget", space="chat:unit:new", key="travel")
        self.store = DreamStore(self.path, self.generate)
        self.assertEqual(self.store.run_due(2*DAY), 0)
        self.assertEqual(self.rpc("search", scope="new", query="通勤")["items"], [])

    def test_invalid_merge_cannot_consume_or_remove_protected_state(self):
        self.rpc("update", action="save", space="chat:unit:group", key="private", text="手工保存")
        self.add("decision|家庭|diet|配菜|private")
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual(self.view()[0]["text"], "手工保存")
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM pending").fetchone()[0], 1)
        self.store.generate = lambda s,p: {"select":["999"]} if ":unit:" not in p["space"] else {"items":[]}
        self.assertEqual(self.store.run_due(DAY), 1)
        self.assertEqual(self.view()[0]["text"], "手工保存")
