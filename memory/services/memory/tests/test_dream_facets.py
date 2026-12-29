"""Selective recall must not turn source links into unrestricted expansion."""
import tempfile
import unittest
from pathlib import Path

from dreams import DAY, DreamStore
from dream_rank import rank, recalling


class FacetRecall(unittest.TestCase):
    def test_comparison_reference_is_not_a_new_comparison(self):
        self.assertTrue(recalling("我拿来对比的两本书是什么？"))
        self.assertFalse(recalling("帮我对比两本书的优缺点。"))

    def test_direct_personal_request_can_use_named_literal_not_generic_brand_overlap(self):
        docs = {1:"平时通过 Foobar 实施代码审查",2:"喜欢散步",3:"通勤乘车",4:"买书"}
        scores = dict(zip(docs.values(), [.48,.47,.30,.29]))
        self.assertEqual(rank("如何学习 Foobar？结合我自身情况",docs,semantic=scores,selective=True), [1])
        self.assertEqual(rank("Foobar 产品和我最近的经历有关吗？",docs,semantic=scores,selective=True), [])

    def test_weak_joint_match_needs_complete_vectors_and_independent_agreement(self):
        docs = {0:"石桥"+"".join(chr(0x5500+i) for i in range(150)),1:"庭院",2:"港湾",3:"河边"}
        scores = dict(zip(docs.values(), [.51,.46,.40,.27]))
        q = "当时讨论河流治理时石桥的防护要求是什么？"
        self.assertEqual(rank(q,docs,semantic=scores,selective=True), [0])
        scores[docs[1]] = .505
        self.assertFalse(rank(q,docs,semantic=scores,selective=True))
        scores.pop(docs[2])
        self.assertFalse(rank(q,docs,semantic=scores,selective=True))

    def test_one_intention_is_not_an_invitation_to_list_every_version(self):
        docs = {0:"北岸仓库通行码在值班处领取",1:"南岸仓库凭登记证入内",2:"机房",3:"图书馆"}
        scores = dict(zip(docs.values(), [.79,.77,.30,.23]))
        self.assertEqual(rank("我打算到北岸仓库",docs,semantic=scores,selective=True),[0])
        self.assertEqual(set(rank("我想比较北岸仓库和南岸仓库",docs,semantic=scores,selective=True)),{0,1})

    def test_later_strong_anchor_can_support_an_independent_followup(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        first = "码头入场预约取票规则"
        subject = "游船登船须登记，出港后不再接受补办。"
        sibling = "行李限五公斤。"
        query = "码头入场预约取票规则里游船如何登船？行李重量限制？"
        scores = {first:.57,subject:.81,sibling:.55}
        # The most literal hit is not the best semantic anchor.
        docs = dict(enumerate((first,subject,sibling)))
        self.assertEqual(rank(query,docs,semantic=scores,selective=True),[0,1])
        def generate(_, payload):
            if payload["space"] == "chat:global":
                return {"select":["1","2","3"]}
            return {"items":[dict(key=str(i),text=t,kind="fact",refs=["1" if i==0 else "2"])
                             for i,t in docs.items()]}
        store = DreamStore(root/"harbor",generate)
        for i,t in enumerate((first,subject+sibling)):
            store.request("chat","ingest",dict(scope="unfiled",threadId="pier",branchId="main",
                          messageId=i,eventId=str(i),user=t,assistant="",at=i+1))
        self.assertEqual(store.run_due(DAY),0)
        with store._db() as db:
            def context():
                return str(store._view(db,["chat:global"],"context",query,scores,[]))
            self.assertIn("五公斤",context())
            scores[subject]=.56
            self.assertNotIn("五公斤",context())

    def test_split_profile_requires_a_named_subject_and_one_same_turn_fact(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        profile = "从事 Robotics 研发"
        routine = "Robot 组装工作只在周末开展。"
        other = "另一处 Robot 工厂提供培训。"
        for linked, ambiguous in ((True,False),(False,False),(True,True)):
            texts = [profile,routine,other]
            def generate(_, payload):
                if payload["space"] == "chat:global":
                    return {"select":["1","2","3"]}
                refs = ["1","1" if linked else "2","1" if ambiguous else "2"]
                return {"items":[dict(key=str(i),text=t,kind="fact",refs=[refs[i]]) for i,t in enumerate(texts)],
                        "ignored": ["2"] if "2" not in refs else []}
            store = DreamStore(root/f"{linked}-{ambiguous}",generate)
            for i,t in enumerate((profile+(routine if linked else "")+(other if ambiguous else ""), routine+other)):
                store.request("chat","ingest",dict(scope="unfiled",threadId="lab",branchId="main",
                              messageId=i,eventId=str(i),user=t,assistant="",at=i+1))
            self.assertEqual(store.run_due(DAY),0)
            def view(q):
                with store._db() as db:
                    scores = {profile:.62, routine:.39, other:.38}
                    return str(store._view(db,["chat:global"],"context",q,scores,[]))
            self.assertNotIn("周末",view("Robotics 的课程怎么安排？"))
            self.assertEqual("周末" in view("结合我的情况安排 Robotics 课程"),linked and not ambiguous)
            store.request("chat","update",dict(space="chat:global",key="1",action="mute"))
            self.assertNotIn("周末",view("结合我的情况安排 Robotics 课程"))

    def test_recalled_details_need_a_live_shared_turn_and_new_terms(self):
        # An extremely specific short title can dominate the normalized score
        # of a longer scenario. The scenario adds two distinct asked-for details.
        main = "松林剧场暑期公益演出场地预约"
        extra = "曾咨询运输和照明费用。" + "".join(chr(0x5500+i) for i in range(170))
        query = "上次松林剧场暑期公益演出场地预约，运输和照明怎么选？"
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for shared in (True,False):
            def generate(_, payload):
                if payload["space"] == "chat:global":
                    return {"select":["1","2"]}
                return {"items":[dict(key="place",text=main,kind="state",refs=["1"]),
                                 dict(key="terms",text=extra,kind="episode",refs=["1" if shared else "2"])]}
            store = DreamStore(root/str(shared),generate)
            for i,user in enumerate([main+extra] if shared else [main,extra]):
                store.request("chat","ingest",dict(scope="unfiled",eventId=str(i),threadId="theatre",
                              branchId="main",messageId=i,user=user,assistant="",at=i+1))
            self.assertEqual(store.run_due(DAY),0)
            # Verify the ordinary scorer does not independently admit the second row.
            self.assertEqual(rank(query,{1:main,2:extra},semantic={main:.79,extra:.68},selective=True),[1])
            def view(ask, score=.68):
                with store._db() as db:
                    return str(store._view(db,["chat:global"],"context",ask,{main:.79,extra:score},[]))
            self.assertNotIn("照明费用",view(query,.53))
            self.assertNotIn("照明费用",view(query.replace("运输和照明", "运输")))
            self.assertNotIn("照明费用",view(query[2:]))
            self.assertEqual("照明费用" in view(query),shared)
            store.request("chat","update",dict(space="chat:global",key="terms",action="forget"))
            self.assertNotIn("照明费用",view(query))

    def test_multi_part_question_only_adds_authorized_sibling_with_a_shared_turn(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        texts = ["展览海报的纸张必须选用棉纸", "装订时使用双线锁边", "餐盒数量共六个"]
        for same in (True, False):
            def generate(_,payload):
                if payload["space"] == "chat:global":
                    return {"select":[c["ref"] for c in payload["changes"]]}
                return {"items":[dict(key=str(n),text=text,kind="preference",refs=["1" if same or n==0 else "2"])
                                 for n,text in enumerate(texts)]}
            store = DreamStore(root/str(same),generate)
            for i,text in enumerate(["。".join(texts)] if same else [texts[0],"。".join(texts[1:])]):
                store.request("chat","ingest",dict(eventId=str(i),threadId="one",branchId="branch",
                              messageId=i,user=text,assistant="",scope="unfiled",at=i+1))
            self.assertEqual(store.run_due(DAY),0)
            scores = dict(zip(texts,[.87,.55,.53]))
            def view(query):
                with store._db() as db:
                    return store._view(db,["chat:global"],"context",query,scores,[])["dreams"][0]["text"]
            single = "展览海报的纸张必须选什么？"
            self.assertNotIn("锁边",view(single))
            question = single + "装订有什么要求？"
            self.assertIn("棉纸",view(question))
            self.assertEqual("锁边" in view(question),same)
            self.assertNotIn("餐盒",view(question))
            store.request("chat","update",dict(space="chat:global",key="1",action="mute"))
            self.assertNotIn("锁边",view(question))

class RelatedHistory(unittest.TestCase):
    def test_compare_adjacent_facts_requires_live_same_branch_and_specific_subject(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        anchor = "南堤工坊的大号样册采用防水封面。"
        extra = "南堤工坊报价含邮费，青山书社不含。"
        query = "上次谈的南堤工坊防水封面大号样册，是怎么比较两家的？"
        # Make the second fact a weak semantic neighbour; the ordinary read
        # must not already include it (use a long, independently detailed body).
        extra += "".join(chr(0x5700+i) for i in range(180))
        scores = {anchor: .61, extra: .47}
        self.assertEqual(rank(query, {1: anchor, 2: extra}, semantic=scores, selective=True), [1])
        for n, (branch, message, at, include) in enumerate([
                ("main", 3, 2, True), ("other", 3, 2, False), ("main", 35, 2, True),
                ("main", 3, 31 * 60_000, True), ("main", 3, DAY - 1, False)]):
            def generate(_, payload):
                if payload["space"] == "chat:global":
                    return {"select": ["1", "2"]}
                return {"items": [dict(key=str(i), kind="fact", text=text, refs=[str(i)])
                                  for i, text in enumerate((anchor, extra), 1)]}
            store = DreamStore(root / str(n), generate)
            for i, text in enumerate((anchor, extra)):
                store.request("chat", "ingest", dict(scope="unfiled", eventId=str(i), threadId="design",
                              branchId=branch if i else "main", messageId=message if i else 1,
                              at=at if i else 1, user=text, assistant=""))
            self.assertEqual(store.run_due(2 * DAY), 0)
            def read(ask):
                with store._db() as db:
                    return str(store._view(db, ["chat:global"], "context", ask, scores, []))
            self.assertEqual("邮费" in read(query), include)
            self.assertNotIn("邮费", read("南堤工坊的大号样册采用防水封面吗？"))
            store.request("chat", "update", dict(space="chat:global", action="mute", key="2"))
            self.assertNotIn("邮费", read(query))

    def test_prior_discussion_beats_similar_plans_only_with_joint_evidence(self):
        from dream_rank import linked_history
        query = "之前说的派送分工，谁负责什么？"
        docs = {0: "新商场的服务部处理委托", 1: "问过 Winter Harbor 派送的要求",
                2: "Winter Harbor 先接单，再交给林场执行。", 3: "东岸库房"}
        scores = dict(zip(docs.values(), [.69, .56, .61, .32]))
        first = ("office", "main", 1)
        second = ("office", "main", 3)
        links = {1: {first: 100}, 2: {first: 100, second: 200}}
        def choose(ask=query):
            return linked_history(ask, docs, docs, {1, 2}, [0], scores, links.get)
        self.assertEqual(choose(), [2, 1])
        self.assertFalse(choose("上次新商场的派送分工，谁负责什么？"))
        self.assertFalse(choose("帮我安排派送分工，谁负责什么？"))
        scores.pop(docs[3])
        self.assertEqual(choose(), [2, 1])
        scores[docs[3]] = .32
        links[2] = {second: 200}
        self.assertFalse(choose())
        links[2] = {first: 100}
        self.assertFalse(choose())


class BoundedExpansion(unittest.TestCase):
    def select(self, query, texts, scores, turns, *, order=None):
        from dream_rank import expand_context
        docs = dict(enumerate(texts))
        semantic = {text: score for text, score in zip(texts, scores) if score is not None}
        if order is None:
            order = rank(query, docs, semantic=semantic, selective=True)
        links = {k: {(t, b, msg): at} for k, (t, b, msg, at) in enumerate(turns)}

        def nearby(thread, branch, start):
            return sorted({(msg, at) for t, b, msg, at in turns
                           if (thread, branch) == (t, b) and at >= start}, key=lambda row: row[::-1])[:4]

        return expand_context(query, docs, docs, set(docs), set(), order, semantic, links.get, nearby=nearby)

    def test_ambiguous_roles_keep_independent_histories_before_the_cut(self):
        q = "我以前说过的在线助手负责转交任务，怎么分工？"
        texts = [f"曾讨论前台助手把任务交给第{i}组。" for i in range(11)]
        texts.append("设想由 NEX 保持在线，交给工作站内的会话执行。")
        turns = [("desk", "main", i, i) for i in range(11)] + [("lab", "main", 1, 1)]
        scores = [.68] * 11 + [.61]
        shown = self.select(q, texts, scores, turns, order=list(range(12)))
        self.assertEqual(shown[:2], [0, 11])
        self.assertLessEqual(len(shown), 8)
        self.assertEqual(self.select(q + "我是指 NEX。", texts, scores, turns), [11])
        # A lexical winner must not hide a close scenario solely due to score normalization.
        self.assertEqual(self.select(q, [texts[0], texts[-1]], [.62, .55], [turns[0], turns[-1]]), [0, 1])

    def test_comparison_conditions_survive_partial_vectors_timeout_and_sparse_event_numbers(self):
        texts = ["我看到厂牌甲的宣传账号。", "和厂牌乙比较。", "我想统计两家的返工率。",
                 "还需要误差范围。", "假期去郊游。"]
        for minutes in (29, 31):
            turns = [("lab", "main", n, at) for n, at in
                     [(1, 1), (6, 2), (19, 3), (25, minutes * 60_000), (26, 40 * 60_000)]]
            for missing in (set(), {4}, {3}, set(range(5))):
                scores = [None if i in missing else s for i, s in enumerate([.54, .72, .55, .46, .25])]
                with self.subTest(minutes=minutes, missing=missing):
                    shown = self.select("那次厂牌比较要求什么统计指标？", texts, scores, turns)
                    self.assertCountEqual(shown, [0, 1, 2, 3])

    def test_dependent_clause_cannot_jump_a_topic_branch_or_named_subject(self):
        q = "之前那次比较有哪些限制？"
        main = "刚才的部署比较先排除托管。"
        addition = "还要支持断网恢复。"
        for gap in (1, 5, 11):
            turns = [("work", "main", 1, 1), ("work", "main", 1+gap, 2)]
            self.assertEqual(self.select(q, [main, addition], [], turns), [0, 1])
        for other in [("work", "alt", 2, 2), ("other", "main", 2, 2), ("work", "main", 2, DAY)]:
            self.assertEqual(self.select(q, [main, addition], [], [turns[0], other]), [0])
        self.assertEqual(self.select(q, [main, "还要支持 X42 系统。"], [], turns), [0])
        self.assertEqual(self.select(q, [main, "中午外出就餐。", addition], [],
                                     [turns[0], ("work", "main", 3, 2), ("work", "main", 6, 3)]), [0])

    def test_distant_qualifier_needs_specific_shared_identity_not_just_similarity(self):
        q = "上次说的北岸工坊样册比较，要收集什么？"
        first = "北岸工坊样册比较涉及印刷。"
        second = "还需要北岸工坊样册的色差范围。"
        for thread in ("home", "lab"):
            turns = [("home", "main", 1, 1), (thread, "main", 50, 3 * DAY)]
            self.assertEqual(self.select(q, [first, second], [], turns, order=[0]), [0, 1])
            unrelated = "还需要南岸工坊样册的色差范围。"
            self.assertEqual(self.select(q, [first, unrelated], [.76, .55], turns, order=[0]), [0])

    def test_same_source_without_a_second_turn_must_not_borrow_another_branch(self):
        from dream_rank import linked_history
        texts = {0: "最近的计划", 1: "问过 North Valley 的分工", 2: "North Valley 负责交付。"}
        scores = dict(zip(texts.values(), [.69, .57, .60]))
        shared = ("lab", "main", 1)
        unrelated = ("lab", "other", 1)
        links = {1: {shared: 1, unrelated: 2}, 2: {shared: 1, ("lab", "other", 2): 3}}
        self.assertFalse(linked_history("之前讨论的分工，谁交付？", texts, texts, {1, 2},
                                        [0], scores, links.get))

    def test_unindexed_nearby_qualifier_cannot_cross_branch_or_survive_muting(self):
        from unittest.mock import Mock
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        texts = ["刚才的部署比较先排除托管服务。", "还要支持离线回滚。", "还需要交通补贴。"]

        def generate(_, payload):
            if payload["space"] == "chat:global":
                return {"select": [c["ref"] for c in payload["changes"]]}
            return {"items": [dict(key=str(i), text=t, kind="episode", refs=[str(i+1)])
                              for i, t in enumerate(texts)]}

        store = DreamStore(root / "conditions", generate)
        for i, text in enumerate(texts):
            store.request("chat", "ingest", dict(scope="unfiled", eventId=str(i), threadId="plan",
                          branchId="main" if i < 2 else "alt", messageId=20*i, at=i+1,
                          user=text, assistant=""))
        self.assertEqual(store.run_due(2 * DAY), 0)
        engine = store.embeddings = Mock()
        engine.scores.return_value = {texts[0]: .72}

        def view():
            return str(store.request("chat", "context", dict(scope="unfiled", query="之前那次比较有哪些限制？")))

        shown = view()
        engine.scores.assert_called_once()
        self.assertIn("离线回滚", shown)
        self.assertNotIn("交通补贴", shown)
        store.request("chat", "update", dict(space="chat:global", key="1", action="mute"))
        engine.scores.return_value = {}
        self.assertNotIn("离线回滚", view())

    def test_dependent_title_winner_recovers_only_the_direct_preceding_turn(self):
        from dream_rank import expand_context
        q = "之前那次比较有哪些限制？"
        bodies = {0: "还要支持离线回滚。", 1: "刚才的部署比较先排除托管服务。"}
        docs = {k: "部署比较 " + v for k, v in bodies.items()}
        order = rank(q, docs, selective=True)
        self.assertEqual(order, [0])
        links = {0: {("lab", "main", 21): 2}, 1: {("lab", "main", 1): 1}}

        def select():
            return expand_context(q, docs, bodies, {0, 1}, set(), order, {}, links.get,
                                  nearby=lambda t, b, at: [(1, 1), (21, 2)] if at == 1 else [(21, 2)])

        self.assertEqual(select(), [1, 0])
        links[1] = {("lab", "elsewhere", 1): 1}
        self.assertEqual(select(), [0])

    def test_shared_role_heading_needs_independent_actors_in_each_scenario(self):
        from dream_rank import expand_context
        q = "之前在线助手的任务是怎么分工的？"
        bodies = {0: "设想由 Cedar 接单并交给 Moss 执行。", 1: "讨论过 Lake 委派给 Brook。"}
        links = {k: {(str(k), "main", 1): 1} for k in bodies}

        def select():
            docs = {k: "助手分工 " + v for k, v in bodies.items()}
            return expand_context(q, docs, bodies, {0, 1}, set(), [0], {}, links.get)

        self.assertEqual(select(), [0, 1])
        bodies[1] = "只讨论了办公室布局。"
        self.assertEqual(select(), [0])

    def test_general_request_uses_durable_default_without_unrelated_biography(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        preference = "我所有项目默认要求断网可用，除非明确例外。"
        background = "我的服务器在北岸，每月开支三百元。"

        def generate(_, payload):
            if payload["space"] == "chat:global":
                return {"select": [c["ref"] for c in payload["changes"]]}
            return {"items": [dict(key="默认约束", text=preference, refs=["1"], kind="core"),
                              dict(key="设备", text=background, refs=["2"], kind="fact")]}

        store = DreamStore(root / "defaults", generate)
        for n, text in enumerate((preference, background), 1):
            store.request("chat", "ingest", dict(scope="unfiled", eventId=str(n), threadId="work",
                          branchId="main", messageId=n, at=n, user=text, assistant=""))
        self.assertEqual(store.run_due(DAY), 0)
        result = store.request("chat", "context", dict(scope="new", query="给我一个桌面笔记工具的最小架构。"))
        self.assertIn("断网可用", str(result))
        self.assertNotIn("服务器", str(result))
        store.request("chat", "update", dict(space="chat:global", key="默认约束", action="mute"))
        result = store.request("chat", "context", dict(scope="new", query="用一句话解释什么是余弦相似度。"))
        self.assertEqual(result["dreams"], [])
