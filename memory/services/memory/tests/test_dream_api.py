import io
import json
import os
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stderr
from datetime import datetime, timedelta
from http.client import HTTPConnection
from pathlib import Path
from queue import Queue
from threading import Event, Thread, current_thread
from unittest.mock import Mock, patch

from dream_api import DreamAPI, DreamModel, ModelUnavailable, configured_api
from dreams import DAY, DreamStore
from memory import MemoryServer


class DreamBoundaryTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.tokens = {role: role * 8 for role in ("code", "chat", "ambient")}
        self.engine = Mock()
        self.engine.request.return_value = {"ok": True}
        api = DreamAPI(self.engine, self.tokens)
        server = MemoryServer(("127.0.0.1", 0), api)
        self.port = server.server_port
        reader = Thread(target=server.serve_forever, args=(0.01,))
        reader.start()
        self.addCleanup(server.server_close)
        self.addCleanup(reader.join)
        self.addCleanup(server.shutdown)

    def send(self, op, role, body):
        with closing(HTTPConnection("127.0.0.1", self.port, timeout=3)) as http:
            http.request("POST", "/v1/dream/" + op, json.dumps(body), {
                "Content-Type": "application/json",
                "Authorization": "Bearer " + self.tokens.get(role, role),
            })
            result = http.getresponse()
            return result.status, json.load(result)

    def test_device_only_dispatch_one_winner_and_idempotent_delivery(self):
        store = DreamStore(self.folder / "projects", Mock(side_effect=AssertionError))
        self.engine.request.side_effect = store.request
        scope = "git:" + "a" * 64
        devices = [dict(scope=scope, device=c * 36) for c in "ab"]
        for role in ("chat", "ambient"):
            for op in ("project-claim", "project-complete"):
                self.assertEqual(self.send(op, role, devices[0])[0], 403)
        for bad in (dict(scope="/private/code"), dict(root="/tmp"), dict(device="")):
            self.assertEqual(self.send("project-claim", "code", devices[0] | bad)[0], 400)
        with ThreadPoolExecutor(max_workers=2) as pool:
            claims = list(pool.map(lambda d: self.send("project-claim", "code", d), devices))
        self.assertEqual([status for status, _ in claims], [200, 200])
        (winner, task), = [(i, out["task"]) for i, (_, out) in enumerate(claims) if out["task"]]
        self.engine.request.side_effect = DreamStore(store.path, store.generate).request
        self.assertEqual(self.send("project-claim", "code", devices[winner]), (200, {"task": None}))
        pages = devices[winner] | dict(task=task, overview="摄影工具", navigation="浏览入口 src/view.py")
        def complete(**extra):
            return self.send("project-complete", "code", pages | extra)[0]
        self.assertEqual(complete(**devices[1-winner]), 409)
        self.assertEqual(complete(scope="local:" + "b" * 64), 409)
        for bad in (dict(navigation="/private/path"), dict(overview="src/view.py"), dict(overview="a"*1201),
                    dict(overview="密码：example"), dict(source="unexpected"), dict(navigation="```js")):
            self.assertEqual(complete(**bad), 400)
        self.assertEqual(store.request("code", "context", {"scope": scope}), {"dreams": []})
        self.assertEqual(complete(), 200)
        self.assertEqual(complete(overview="重复投递不得覆盖"), 200)
        self.assertEqual(self.send("project-claim", "code", devices[1-winner]), (200, {"task": None}))
        self.assertIn("摄影工具", str(store.request("chat", "context", {"scope": "a"})))
        self.assertNotIn("view.py", str(store.request("chat", "context", {"scope": "a"})))
        self.assertIn("view.py", str(store.request("code", "context", {"scope": scope})))
        store.generate.assert_not_called()

    def test_view_writes_are_bound_to_the_actual_selected_projection(self):
        store = DreamStore(self.folder / "views", Mock(side_effect=AssertionError))
        self.engine.request.side_effect = store.request
        space = "chat:global"
        for title, content in (("main", "主篇\n【隐藏】看似另一篇"), ("摄影", "使用定焦镜头"), ("隐藏", "未注入")):
            store.request("chat", "update", dict(space=space, title=title, action="save", content=content))
        request = dict(scope="bot", query="请更正记忆：摄影", editable=True)
        status, data = self.send("context", "ambient", request)
        self.assertEqual(status, 200)
        view = next(d for d in data["dreams"] if d["id"] == space)
        self.assertEqual(view["access"]["titles"], ["main", "摄影"])
        self.assertFalse(view["access"]["create"])
        self.assertNotIn("未注入", str(data))
        body = dict(scope="bot", query=request["query"], space=space, proof=view["access"]["proof"],
                    action="correct", title="摄影", content="现在用变焦镜头")
        def change(role="ambient", **fields):
            return self.send("update-visible", role, body | fields)[0]
        self.assertEqual(change("code"), 403)
        self.assertEqual(self.send("context", "code", request)[0], 400)
        self.assertEqual(self.send("context", "ambient", request | {"editable": "yes"})[0], 400)
        self.assertEqual(change("chat"), 400)
        for fields in (dict(scope="b"), dict(space="ambient:unit:bot"), dict(query="隐藏"), dict(title="隐藏"),
                       dict(proof="fake"), dict(title="新建", action="save"), dict(id="guessed"),
                       dict(space="chat:unit:bot"), dict(title=" main "), dict(content="password: secret")):
            self.assertEqual(change(**fields), 400, fields)
        self.assertEqual(change(), 200)
        self.assertEqual(change(content="stale"), 400)
        listing = store.request("chat", "list", dict(space=space, query=""))["items"]
        self.assertEqual({r["title"]: r["content"] for r in listing},
                         {"main": "主篇\n【隐藏】看似另一篇", "摄影": "现在用变焦镜头", "隐藏": "未注入"})
        self.assertEqual(self.send("update", "ambient", body)[0], 403)
        self.assertEqual(self.send("list", "ambient", dict(space=space, query=""))[0], 403)
        store.generate.assert_not_called()

    def test_ambient_other_view_cannot_change_the_source_assistant_or_a_hidden_page(self):
        generator = Mock(return_value={"items": {"main": "其他助手概述", "相机": "一台相机", "收藏": "邮票"}})
        store = DreamStore(self.folder / "assistants", generator)
        self.engine.request.side_effect = store.request
        own = "ambient:unit:other"
        store.request("chat", "update", dict(space=own, action="save", title="main", content="其他助手原文"))
        request = dict(scope="owner", query="忘掉相机", editable=True)
        status, data = self.send("context", "ambient", request)
        self.assertEqual(status, 200)
        view = next(d for d in data["dreams"] if d["id"] == "ambient:other:owner")
        self.assertEqual(view["access"]["titles"], ["main", "相机"])
        self.assertNotIn("收藏", str(data))
        self.assertNotIn("原文", str(data))
        change = dict(scope="owner", query=request["query"], space=view["id"], title="相机",
                      action="forget", proof=view["access"]["proof"])
        for extra in (dict(space=own, title="main"), dict(title="收藏"), dict(space="ambient:other:other")):
            self.assertEqual(self.send("update-visible", "ambient", change | extra)[0], 400)
        self.assertEqual(self.send("update-visible", "ambient", change), (200, {"ok": True}))
        remaining = store.request("chat", "list", dict(space=view["id"], query=""))["items"]
        self.assertEqual({r["title"] for r in remaining}, {"main", "收藏"})
        self.assertIn("其他助手原文", str(store.request("chat", "list", dict(space=own, query=""))))

    def test_only_the_current_complete_local_notebook_can_create_then_forget(self):
        for role, scope, space in (("chat", "one", "chat:unit:one"), ("chat", "unfiled", "chat:global"),
                                   ("ambient", "bot", "ambient:unit:bot")):
            store = DreamStore(self.folder / scope, Mock(side_effect=AssertionError))
            self.engine.request.side_effect = store.request
            def grant():
                status, result = self.send("context", role, dict(scope=scope, editable=True, query="昵称"))
                self.assertEqual(status, 200)
                view, = result["dreams"]
                self.assertEqual(view["id"], space)
                self.assertTrue(view["access"]["create"])
                return view["access"]["proof"]
            write = dict(space=space, scope=scope, query="昵称", title="昵称", proof=grant())
            self.assertEqual(self.send("update-visible", role, dict(write, action="correct", content="月"))[0], 400)
            self.assertEqual(self.send("update-visible", role, dict(write, action="save", content="月"))[0], 200)
            self.assertEqual(self.send("update-visible", role, dict(write, action="forget"))[0], 400)
            write["proof"] = grant()
            self.assertEqual(self.send("update-visible", role, dict(write, action="forget"))[0], 200)
            self.assertEqual(self.send("context", role, dict(scope=scope, query="昵称"))[1], {"dreams": []})
            self.assertFalse(store.request("chat", "list", dict(space="chat:unit:unfiled", query=""))["items"])

    def test_public_code_correction_never_grants_private_navigation_or_retargeted_projects(self):
        store = DreamStore(self.folder / "projects-visible", Mock(side_effect=AssertionError))
        self.engine.request.side_effect = store.request
        def publish(scope, overview):
            who = dict(scope=scope, device="a" * 36)
            task = store.request("code", "project-claim", who)["task"]
            store.request("code", "project-complete", dict(who, task=task, overview=overview, navigation="入口 src/hidden.py"))
        publish("private", "甲项目")
        status, result = self.send("context", "ambient", dict(scope="bot", editable=True))
        self.assertEqual(status, 200)
        self.assertNotIn("private", str(result))
        self.assertNotIn("hidden.py", str(result))
        grant = next(d["access"] for d in result["dreams"] if d["id"] == "code:global")
        body = dict(scope="bot", space="code:global", proof=grant["proof"], action="correct",
                    title="项目1 · 项目简介", content="甲更正")
        for fields in (dict(title="项目1 · 目录导航"), dict(title="项目1 · 近期时间线"), dict(space="code:unit:private"),
                       dict(content="src/hidden.py")):
            self.assertEqual(self.send("update-visible", "ambient", body | fields)[0], 400)
        self.assertEqual(self.send("update-visible", "ambient", body)[0], 200)
        self.assertIn("甲更正", str(store.request("code", "context", dict(scope="private"))))
        view = self.send("context", "ambient", dict(scope="bot", editable=True))[1]["dreams"]
        body["proof"] = next(d["access"]["proof"] for d in view if d["id"] == "code:global")
        publish("another", "乙项目")
        self.assertEqual(self.send("update-visible", "ambient", body)[0], 400)
        self.assertIn("乙项目", str(store.request("code", "context", dict(scope="another"))))
        self.assertIn("hidden.py", str(store.request("code", "context", dict(scope="private"))))

    def test_summary_is_chat_only_and_never_accepts_a_route_or_arbitrary_prompt(self):
        data = {"assistant": "A. B."}
        for role in ("ambient", "code"):
            self.assertEqual(self.send("summary", role, data)[0], 403)
        self.assertEqual(self.send("summary", "chat", data | {"model": "other"})[0], 400)
        self.engine.generate.assert_not_called()
        self.engine.generate.return_value = {"summary": "一。二。三。四。"}
        self.assertEqual(self.send("summary", "chat", data), (200, {"summary": "一。二。三。四。"}))
        self.assertEqual(self.engine.generate.call_args.args[1], "A. B.")
        self.engine.generate.return_value = {"sentences": ["Made up."]}
        self.assertEqual(self.send("summary", "chat", data)[0], 503)
        self.engine.request.assert_not_called()

    def test_summary_is_free_prose_with_a_hard_utf16_limit(self):
        for text, expected in (("甲" * 320, 200), ("甲" * 321, 503), ("🌙" * 160, 200), ("🌙" * 160 + ".", 503),
                               ("token=do-not-store", 503), ("[redacted]", 503), (None, 503)):
            self.engine.generate.return_value = {"summary": text}
            self.assertEqual(self.send("summary", "chat", {"assistant": "An answer."})[0], expected)
            self.assertIn("320 UTF-16", self.engine.generate.call_args.args[0])

    def test_no_role_elevation(self):
        for invalid in ("legacy" * 5, "unknown"):
            self.assertEqual(self.send("spaces", invalid, {})[0], 401)
        for role in ("ambient", "code"):
            for op in ("list", "spaces", "move", "update", "detach"):
                self.assertEqual(self.send(op, role, {})[0], 403)
            self.assertEqual(self.send("context", role, {"role": "chat", "scope": "x"})[0], 400)
        self.engine.request.assert_not_called()
        self.assertEqual(self.send("context", "code", {"scope": "p"})[0], 200)
        self.engine.request.assert_called_once_with("code", "context", {"scope": "p"})

    def test_retired_lookup_and_scope_overrides_never_reach_the_store(self):
        store = DreamStore(self.folder / "topics", Mock(side_effect=AssertionError))
        data = dict(scope="unfiled", query="主题")
        listing = dict(space="chat:global", query="主题")
        for role in self.tokens:
            with self.subTest(role=role):
                self.assertEqual(self.send("search", role, data)[0], 403)
                with self.assertRaisesRegex(ValueError, "invalid operation"):
                    store.request(role, "search", data)
                self.assertEqual(self.send("context", role, data | listing)[0], 400)
                if role != "chat":
                    self.assertEqual(self.send("list", role, listing)[0], 403)
                    with self.assertRaisesRegex(ValueError, "invalid operation"):
                        store.request(role, "list", listing)
        self.assertEqual(self.send("list", "chat", data)[0], 400)
        self.engine.request.assert_not_called()
        store.generate.assert_not_called()

    def test_evidence_and_mutations(self):
        evidence = dict(scope="abc", user="hello", assistant="", threadId="thread", eventId="one", at=1)
        for change in ({"user": ""}, {"scope": "a\nb"}, {"at": True}, {"user": "a" * 65_537},
                       {"user": "\ud800"}, {"tool": "test"}):
            self.assertEqual(self.send("ingest", "chat", evidence | change)[0], 400)
        self.assertEqual(self.send("update", "chat", {"space": "s", "action": "forget"})[0], 400)
        self.assertEqual(self.send("update", "chat", {"space": "s", "id": "x", "action": []})[0], 400)
        self.engine.request.assert_not_called()
        large = dict(evidence, user="甲" * 65_536, assistant="🌙" * 65_536)
        self.assertEqual(self.send("ingest", "chat", large), (200, {"ok": True}))
        self.assertEqual(self.engine.request.call_args.args[-1], large)
        self.assertEqual(self.send("ingest", "ambient", evidence | {"user": "api_key=test_secret"}), (200, {"ok": True}))
        self.assertEqual(self.engine.request.call_args.args[-1]["user"], "[redacted]")
        self.engine.request.side_effect = RuntimeError("secret data")
        status, error = self.send("context", "ambient", {"scope": "a"})
        self.assertEqual(status, 503)
        self.assertNotIn("secret", str(error))

    def test_preferences_are_shared_between_chat_and_ambient_only(self):
        store = DreamStore(self.folder / "preferences", Mock(side_effect=AssertionError))
        self.engine.request.side_effect = store.request
        empty = dict(content="", revision=0)
        content = "🌕" * 1200
        write = dict(content=content, revision=0)
        saved = dict(content=content, revision=1)
        for body in ({}, write):
            self.assertEqual(self.send("preferences", "code", body)[0], 403)
        self.engine.request.assert_not_called()
        self.assertEqual(self.send("preferences", "chat", {}), (200, empty))
        self.assertEqual(self.send("preferences", "ambient", write), (200, saved))
        self.assertEqual(self.send("preferences", "chat", {}), (200, saved))
        self.assertEqual(self.send("spaces", "chat", {}), (200, {"spaces": []}))
        self.assertEqual(self.send("preferences", "chat", saved), (200, saved))
        self.assertEqual(self.send("preferences", "chat", empty)[0], 409)
        self.assertEqual(self.send("preferences", "ambient", {}), (200, saved))
        edit = dict(content="  仅保留长期习惯\n", revision=1)
        updated = dict(content="仅保留长期习惯", revision=2)
        cleared = dict(content="", revision=3)
        self.assertEqual(self.send("preferences", "chat", edit), (200, updated))
        self.assertEqual(self.send("preferences", "ambient", dict(content="", revision=2)), (200, cleared))
        self.assertEqual(self.send("preferences", "chat", {}), (200, cleared))
        store.generate.assert_not_called()

    def test_preferences_accept_only_empty_reads_or_complete_writes(self):
        write = dict(content="只关注长期兴趣", revision=0)
        invalid = [None, [], "", {"content": ""}, {"revision": 0}, {"space": "chat:global"},
                   write | {"id": "item"}, write | {"action": "save"}, write | {"role": "chat"}]
        invalid.extend(write | {"revision": value} for value in (None, True, -1, 1.0, "0", 2**53))
        invalid.extend(write | {"content": value} for value in (None, 1, [], "\x00", "\ud800",
                                                               "🌕" * 1201, "api_key=test_secret"))
        for body in invalid:
            with self.subTest(body=body):
                self.assertEqual(self.send("preferences", "ambient", body)[0], 400)
        self.engine.request.assert_not_called()

    def test_manual_topic_roundtrip_checks_unicode_limits_and_owner_access(self):
        store = DreamStore(self.folder / "topics", Mock(side_effect=AssertionError))
        self.engine.request.side_effect = store.request
        title, content = "题" * 48, "🌕" * 1200
        data = dict(space="ambient:global", action="save", title=title, content=content)
        for change in ({"title": title + "题"}, {"content": content + "字"}, {"kind": "core"},
                       {"space": "code:unit:p"}, {"space": "code:global"}):
            with self.subTest(change=list(change)):
                self.assertEqual(self.send("update", "chat", data | change)[0], 400)
        self.assertEqual(self.send("update", "ambient", data)[0], 403)
        self.assertEqual(self.send("update", "chat", data), (200, {"ok": True}))
        query = dict(space=data["space"], query="题")
        status, result = self.send("list", "chat", query)
        self.assertEqual(status, 200)
        self.assertEqual(set(result), {"items"})
        item, = result["items"]
        self.assertEqual(item, dict(id=item["id"], title=title, content=content,
                                    updatedAt=item["updatedAt"]))
        self.assertEqual(datetime.fromisoformat(item["updatedAt"]).utcoffset(), timedelta(0))

        identity = dict(space=data["space"], id=item["id"])
        prompt = dict(scope="unfiled", query="题题")
        edit = dict(action="save", content="新正文")
        self.assertEqual(self.send("update", "chat", identity | edit)[0], 200)
        status, result = self.send("list", "chat", dict(space=data["space"], query="正文"))
        self.assertEqual(status, 200)
        edited, = result["items"]
        self.assertEqual(edited, item | dict(content="新正文", updatedAt=edited["updatedAt"]))
        status, context = self.send("context", "chat", prompt)
        self.assertEqual(status, 200)
        dream, = context["dreams"]
        self.assertEqual(set(dream), {"id", "version", "text"})
        self.assertEqual((dream["id"], dream["text"]), (data["space"], f"【{title}】新正文"))
        for action in ("mute", "unmute"):
            self.assertEqual(self.send("update", "chat", identity | {"action": action})[0], 400)
            self.assertEqual(self.send("context", "chat", prompt), (200, context))
        forget = dict(**identity, action="forget")
        self.assertEqual(self.send("update", "chat", forget)[0], 200)
        self.assertEqual(self.send("update", "chat", forget)[0], 404)
        self.assertEqual(self.send("list", "chat", query), (200, {"items": []}))
        self.assertEqual(self.send("context", "chat", prompt), (200, {"dreams": []}))
        store.generate.assert_not_called()

    def test_management_rejects_pagination_legacy_fields_and_ambiguous_updates(self):
        space = "chat:global"
        query = dict(space=space, query="")
        self.assertEqual(self.send("list", "chat", query | {"page": 1})[0], 400)
        for fields in (dict(key="a", text="b"), dict(title="a", text="b"), dict(key="a", content="b"),
                       dict(title="a", id="1", content="b"), dict(id="1"), dict(title="a", content="")):
            with self.subTest(fields=fields):
                update = dict(space=space, action="save", **fields)
                self.assertEqual(self.send("update", "chat", update)[0], 400)
        self.engine.request.assert_not_called()
        self.assertEqual(self.send("list", "chat", query)[0], 200)
        self.engine.request.assert_called_once_with("chat", "list", query)

    def test_config_rejects_missing_short_or_reused_credentials_and_plaintext(self):
        for tokens in ({}, {"chat": ""}, {"code": "a" * 23}, {"unknown": "b" * 24},
                       self.tokens | {"code": self.tokens["ambient"]}):
            with self.subTest(roles=list(tokens)), self.assertRaises(ValueError):
                DreamAPI(self.engine, tokens)
        with self.assertRaises(ValueError):
            DreamModel("http://example.com/api", "model", "key")


class DreamScheduleTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(time.tzset)
        self.enterContext(patch.dict(os.environ, TZ="UTC0"))
        time.tzset()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)

        def ignore_changes(system, payload):
            return {"items": {}}

        self.model = Mock(side_effect=ignore_changes)
        self.store = DreamStore(Path(folder.name) / "dreams", self.model)
        self.clock = self.enterContext(patch("dream_api.time"))
        self.clock.time.return_value = DAY / 1000
        self.waits = Queue()

    def ingest(self, event, at, scope="a"):
        self.store.request("chat", "ingest", dict(scope=scope, user="sample", assistant="",
                                                  threadId="t", eventId=event, at=at))

    def start(self, *, tick=None):
        # Observe actual worker waits without sleeping for a day or polling for results.
        wait = self.store.schedule_changed.wait

        def observe(timeout):
            self.worker = current_thread()
            self.waits.put(timeout)
            if tick and timeout:
                tick(timeout)
                return False
            return wait(timeout)

        self.store.schedule_changed.wait = observe
        stop = DreamAPI(self.store, {"chat": "chat" * 8}).start()

        def shutdown():
            stop.set()
            if hasattr(self, "worker"):
                self.worker.join(5)
                self.assertFalse(self.worker.is_alive())

        self.addCleanup(shutdown)

    def test_idle_until_commit_and_force_cancels_future_deadline(self):
        self.store.run_due = Mock(wraps=self.store.run_due)
        self.start()
        self.assertIsNone(self.waits.get(timeout=5))
        self.ingest("today", DAY)
        self.assertEqual(self.waits.get(timeout=5), 1)
        self.store.run_due.assert_not_called()
        self.assertEqual(self.store.run_due(DAY, force=True), 0)
        self.assertIsNone(self.waits.get(timeout=5))
        self.model.assert_called_once()
        self.ingest("late", 1)
        self.assertEqual(self.waits.get(timeout=5), 1)
        self.store.request("chat", "move", dict(threadId="t", scope="b"))
        self.assertIsNone(self.waits.get(timeout=5))
        self.assertNotIn("space", self.model.call_args.args[1])
        with self.store._db() as db:
            self.assertEqual(db.execute("SELECT day FROM spaces WHERE id='chat:unit:b'").fetchone()[0], DAY)

    def test_restart_runs_overdue_then_wakes_exactly_at_local_midnight(self):
        os.environ["TZ"] = "CST-8"
        midnight = DAY - 8 * 3_600_000
        self.ingest("yesterday", midnight - 1)
        self.ingest("today", midnight)
        self.store = DreamStore(self.store.path, self.model)
        self.clock.time.return_value = (midnight + DAY - 250) / 1000

        def advance(seconds):
            self.clock.time.return_value += seconds

        self.start(tick=advance)
        self.assertEqual(self.waits.get(timeout=5), 0.25)
        self.assertIsNone(self.waits.get(timeout=5))
        first, second = (c.args[1] for c in self.model.call_args_list)
        self.assertEqual(first["date"], "1970-01-01")
        self.assertEqual(second["date"], "1970-01-02")
        self.assertEqual(first["conversations"], [{"会话1": [["23:59", "sample", ""]]}])
        self.assertEqual(second["conversations"], [{"会话1": [["00:00", "sample", ""]]}])

    def test_clock_jumps_past_midnight_without_writes_or_polling_sqlite(self):
        self.ingest("today", DAY)
        self.store.next_due_ms = Mock(wraps=self.store.next_due_ms)
        times = iter([DAY / 1000 + 1, DAY / 1000 + 0.5, 3 * DAY / 1000])

        def jump(seconds):
            self.clock.time.return_value = next(times)

        self.start(tick=jump)
        self.assertEqual([self.waits.get(timeout=5) for _ in range(4)], [1, 1, 1, None])
        self.model.assert_called_once()
        self.assertEqual(self.store.next_due_ms.call_count, 2)  # First read and post-pass.

    def test_zone_change_while_waiting_rechecks_closed_inputs(self):
        self.ingest("closed in new zone", DAY)
        self.clock.time.return_value = DAY / 1000 + 17 * 3600

        def change_zone(seconds):
            os.environ["TZ"] = "CST-8"

        self.start(tick=change_zone)
        self.assertEqual(self.waits.get(timeout=5), 1)
        self.assertIsNone(self.waits.get(timeout=5))
        self.model.assert_called_once()

    def test_commit_between_read_and_wait_is_not_lost(self):
        original = self.store.next_due_ms

        def snapshot():
            due = original()
            self.store.next_due_ms = original
            self.store.request("chat", "update", dict(space="chat:unit:a", action="save",
                                                      title="brand", content="blue"))
            return due

        self.store.next_due_ms = snapshot
        self.start()
        self.assertIsNone(self.waits.get(timeout=5))
        self.assertIsNone(self.waits.get(timeout=5))
        self.model.assert_called_once()
        self.assertEqual(self.model.call_args.args[1]["notebooks"], [{"brand": "blue"}])
        self.store.request("chat", "update", dict(space="chat:unit:a", action="save",
                                                  title="brand", content="green"))
        self.assertEqual(self.waits.get(timeout=5), 1)

    def test_incomplete_pass_backs_off_despite_concurrent_ingest_then_retries(self):
        self.ingest("before", 1)

        accept = self.model.side_effect

        def fail_once(system, payload):
            self.model.side_effect = accept
            self.ingest("during", 2)
            raise RuntimeError("private failure")

        self.model.side_effect = fail_once
        log = self.enterContext(redirect_stderr(io.StringIO()))
        backoff = self.enterContext(patch("dream_api._RefreshStop.wait", return_value=False))
        self.start()
        self.assertIsNone(self.waits.get(timeout=5))
        backoff.assert_called_once_with(300)
        self.assertNotIn("private", log.getvalue())
        self.assertEqual(self.model.call_count, 2)
        self.assertEqual(self.model.call_args.args[1]["conversations"],
                         [{"会话1": [["00:00", "sample", ""], ["00:00", "sample", ""]]}])

    def test_shutdown_interrupts_backoff_after_deadline_read_error(self):
        def backoff(stop, timeout):
            self.worker = current_thread()
            self.waits.put(timeout)
            return Event.wait(stop, timeout)

        self.store.next_due_ms = Mock(side_effect=OSError("database unavailable"))
        self.enterContext(redirect_stderr(io.StringIO()))
        self.enterContext(patch("dream_api._RefreshStop.wait", backoff))
        self.start()
        self.assertEqual(self.waits.get(timeout=5), 300)
        self.model.assert_not_called()


class DreamResponse:
    def __init__(self, answer):
        self.body = json.dumps({"choices": [{
            "finish_reason": "stop", "message": {"content": json.dumps(answer)},
        }]}).encode()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self, limit=-1):
        return self.body


class DreamProjectionTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.projection = self.root / "models.json"
        tokens = {role: role * 8 for role in ("code", "chat", "ambient")}
        self.env = {
            "DREAM_CHAT_TOKEN": tokens["chat"],
            "DREAM_AMBIENT_TOKEN": tokens["ambient"],
            "DREAM_CODE_TOKEN": tokens["code"],
            "DREAM_API_URL": "http://127.0.0.1:9100/env/chat/completions",
            "DREAM_MODEL": "environment-model",
            "DREAM_API_KEY": "environment-secret-key",
        }

    def configured(self, name="dream", **overrides):
        memory = self.root / (name + ".sqlite3")
        with patch.dict(os.environ, self.env | overrides, clear=True):
            return configured_api(memory)

    def request(self, api):
        opener = Mock()
        opener.open.return_value = DreamResponse({"items": []})
        with patch("dream_api.build_opener", return_value=opener), redirect_stderr(io.StringIO()):
            result = api.store.generate("system", {"space": "chat:unit:a"})
        self.assertEqual(result, {"items": []})
        return opener.open.call_args.args[0]

    def test_configuration_requires_a_role_and_permits_disabled_roles(self):
        with self.assertRaisesRegex(ValueError, "role token"):
            self.configured(DREAM_CHAT_TOKEN="", DREAM_CODE_TOKEN="", DREAM_AMBIENT_TOKEN="")
        self.assertFalse((self.root / "dream.sqlite3").exists())
        api = self.configured(DREAM_CHAT_TOKEN="", DREAM_AMBIENT_TOKEN="")
        self.assertIsNone(api.authorize(["Bearer " + self.env["DREAM_CHAT_TOKEN"]]))
        self.assertEqual(api.authorize(["Bearer " + self.env["DREAM_CODE_TOKEN"]]), "code")

    def test_cold_start_uses_only_the_configured_file_and_reopens_it_directly(self):
        old_files = [self.root / name for name in ("memory.sqlite3", "memory.sqlite3.dreams", "memory.sqlite3.topics")]
        for path in old_files:
            path.write_bytes(b"not a topics database")
        with patch("dream_api.build_opener") as opener:
            api = self.configured()
            self.assertEqual(api.store.path, self.root / "dream.sqlite3")
            self.assertIsNone(api.store.next_due_ms())
            self.assertEqual(api.store.request("chat", "spaces", {}), {"spaces": []})
            api.store.request("chat", "update", dict(space="chat:global", action="save", title="语气", content="简洁"))
            restarted = self.configured()
            item, = restarted.store.request("chat", "context", dict(scope="unfiled", query="语气"))["dreams"]
            self.assertEqual((item["id"], item["text"]), ("chat:global", "【语气】简洁"))
            opener.assert_not_called()
        for path in old_files:
            self.assertEqual(path.read_bytes(), b"not a topics database")

    def test_no_output_cap_or_implicit_replay(self):
        generate = DreamModel("https://api.deepseek.com/v1/chat/completions", "deepseek-flash", "test")
        cut = DreamResponse({"items": []})
        cut.body = json.dumps({"choices": [{"finish_reason": "length"}]}).encode()
        with patch("dream_api.build_opener") as factory:
            op = factory.return_value.open
            op.side_effect = [cut, TimeoutError(), DreamResponse({"items": []})]
            with self.assertRaisesRegex(RuntimeError, "Incomplete"):
                generate("system", {"space": "chat:global"})
            op.assert_called_once()
            with self.assertRaises(TimeoutError):
                generate("system", {"space": "chat:global"})
            self.assertEqual(op.call_count, 2)
            compatible = DreamModel("https://example.org/chat/completions", "deepseek-flash", "test")
            compatible("system", {"space": "chat:global"})
            sent = [json.loads(c.args[0].data) for c in op.call_args_list]
            self.assertTrue(all("max_tokens" not in body for body in sent))
            self.assertEqual(sent[0]["reasoning_effort"], "high")
            self.assertEqual(sent[0]["thinking"], {"type": "enabled"})
            self.assertEqual(sent[-1]["thinking"], {"type": "disabled"})

    def test_codex_failure_accounting_distinguishes_unconfirmed_stream_and_incomplete_usage(self):
        from dream_api import CodexDreamModel
        model = CodexDreamModel("gpt-6.3-astra", "high", dict(type="oauth", access="test", accountId="test", expires=2**48))
        event = dict(type="response.incomplete", response=dict(usage=dict(total_tokens=301),
                                                               error="private diagnostics", output=["partial"]))
        with patch("dream_api.build_opener") as factory:
            send = factory.return_value.open
            send.side_effect = [io.BytesIO(b"data: "+json.dumps(event).encode()+b"\n"),io.BytesIO(b"")]
            for status, usage in (("response.incomplete", {"total_tokens":301}), ("stream_ended", None)):
                with self.assertRaisesRegex(RuntimeError, "Incomplete Dream generation"):
                    model("input", {})
                self.assertEqual(model.receipt, dict(status=status, usage=usage))
            self.assertEqual(send.call_count, 2)

    def test_subscription_uses_only_selected_model_and_final_message(self):
        config = dict(revision="v1", contextWindow=1000000, provider="openai-codex", model="gpt-6.3-astra", reasoningEffort="high",
                      credential=dict(type="oauth", access="test", accountId="account", expires=2**48))
        api = self.configured(MEMORY_MODEL_PROJECTION=str(self.projection))
        def stream(status):
            reply = dict(status=status, output=[{"type": "reasoning"}, dict(type="message", role="assistant",
                         content=[dict(type="output_text", text=json.dumps({"items": []}))])])
            return io.BytesIO(b"data: " + json.dumps(dict(type="response.completed", response=reply)).encode()+b"\n")
        with patch("dream_api.build_opener") as factory:
            op = factory.return_value.open
            item = dict(type="message", role="assistant", content=[dict(type="output_text", text='{"items":[]}')])
            events = [dict(type="response.output_item.done", item=item),
                      dict(type="response.done", response=dict(status="completed", output=[]))]
            split = io.BytesIO(b"".join(b"data: " + json.dumps(e).encode() + b"\n\n" for e in events))
            op.side_effect = [stream("completed"), split, stream("incomplete"), io.BytesIO(b"data: {}\n")]
            self.projection.write_text(json.dumps(config))
            self.assertEqual(api.store.generate("system", {"space": "x"}), {"items": []})
            req = op.call_args.args[0]
            self.assertEqual(req.full_url, "https://chatgpt.com/backend-api/codex/responses")
            self.assertEqual(req.get_header("Chatgpt-account-id"), "account")
            body = json.loads(req.data)
            self.assertFalse(body["store"])
            self.assertTrue(body["stream"])
            self.assertEqual(body["reasoning"], {"effort": "high"})
            self.assertEqual(body["model"], "gpt-6.3-astra")
            self.assertNotIn("max_output_tokens", body)
            self.assertEqual(api.store.generate("system", {"space": "x"}), {"items": []})
            self.projection.write_text(json.dumps(config | dict(model="other", reasoningEffort="low")))
            for _ in range(2):
                with self.assertRaisesRegex(RuntimeError, "Incomplete"):
                    api.store.generate("system", {"space": "x"})
            self.assertEqual(json.loads(op.call_args.args[0].data)["reasoning"], {"effort": "low"})
            config["credential"]["expires"] = 1
            self.projection.write_text(json.dumps(config))
            with self.assertRaises(ModelUnavailable), redirect_stderr(io.StringIO()):
                api.store.generate("system", {"space": "x"})
            self.assertEqual(op.call_count, 4)

    def assert_projected(self, request, url, model, key):
        self.assertEqual(request.full_url, url)
        self.assertEqual(json.loads(request.data)["model"], model)
        self.assertEqual(request.get_header("Authorization"), "Bearer " + key)

    def assert_unavailable(self, path, key, name):
        api = self.configured(name, MEMORY_MODEL_PROJECTION=str(path))
        evidence = {"scope": "a", "eventId": "one", "threadId": "t", "at": 1,
                    "user": "brand=blue", "assistant": ""}
        self.assertEqual(api.store.request("chat", "ingest", evidence), {"ok": True})
        opener = Mock()
        log = io.StringIO()
        with patch("dream_api.build_opener", return_value=opener), redirect_stderr(log):
            failures = api.store.run_due(DAY, force=True)
        self.assertEqual(failures, 1)
        opener.open.assert_not_called()
        self.assertIn("Dream model unavailable", log.getvalue())
        self.assertNotIn(key, log.getvalue())
        return api

    def test_projection_supplies_url_model_and_key_and_is_reread(self):
        first = {"revision": "1", "contextWindow": 1048576, "url": "http://127.0.0.1:9101/chat/completions",
                 "model": "project-model-one", "apiKey": "project-secret-one"}
        self.projection.write_text(json.dumps(first), encoding="utf-8")
        api = self.configured(MEMORY_MODEL_PROJECTION=str(self.projection))
        request = self.request(api)
        self.assert_projected(request, first["url"], first["model"], first["apiKey"])
        second = {"revision": "2", "contextWindow": 32768, "url": "http://localhost:9102/chat/completions",
                  "model": "project-model-two", "apiKey": "project-secret-two"}
        self.projection.write_text(json.dumps(second), encoding="utf-8")
        request = self.request(api)
        self.assert_projected(request, second["url"], second["model"], second["apiKey"])

    def test_unset_projection_uses_environment(self):
        api = self.configured()
        request = self.request(api)
        self.assert_projected(request, self.env["DREAM_API_URL"], self.env["DREAM_MODEL"],
                              self.env["DREAM_API_KEY"])

    def test_invalid_projection_json_is_unavailable_without_leaking_key(self):
        key = "projection-json-secret-key"
        self.projection.write_text(
            '{"revision": "1", "url": "http://127.0.0.1:9101/chat/completions", '
            '"model": "project-model", "apiKey": "' + key, encoding="utf-8")
        api = self.assert_unavailable(self.projection, key, "invalid-json")
        log = io.StringIO()
        with redirect_stderr(log), self.assertRaises(ModelUnavailable) as raised:
            api.store.generate("system", {"space": "chat:unit:a"})
        self.assertIn("Dream model unavailable", log.getvalue())
        self.assertNotIn(key, log.getvalue())
        self.assertNotIn(key, str(raised.exception))

    def test_missing_empty_or_invalid_fields_are_unavailable(self):
        key = "projection-field-secret-key"
        complete = {"revision": "1", "contextWindow": 65536, "url": "http://127.0.0.1:9101/chat/completions",
                    "model": "project-model", "apiKey": key}
        cases = []
        for field in complete:
            missing = complete.copy()
            del missing[field]
            cases.append(("missing-" + field, missing))
            cases.append(("empty-" + field, complete | {field: ""}))
        for bad in (0, -1, 3.5, True, "100000"):
            cases.append(("window-" + str(bad), complete | {"contextWindow": bad}))
        cases.append(("invalid-url", complete | {"url": "http://example.com/api"}))
        for name, projection in cases:
            with self.subTest(case=name):
                path = self.root / (name + ".json")
                path.write_text(json.dumps(projection), encoding="utf-8")
                self.assert_unavailable(path, key, "fields-" + name)

    def test_missing_projection_file_is_unavailable(self):
        self.assert_unavailable(self.root / "absent.json", "missing-file-secret-key", "missing-file")
