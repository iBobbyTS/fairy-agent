"""Implicit personal decisions use existing, authorized recall evidence only."""

import unittest

from dream_rank import personal_context, rank


class PersonalContext(unittest.TestCase):
    query = "我该选折叠车还是旅行车？"
    routine = "用户每天出门都得把代步工具扛上六楼。"

    def setUp(self):
        self.docs = {1: self.routine, 2: "常在窗台种花", 3: "周末学习乐器", 4: "喜欢慢节奏的小说"}
        self.records = self.docs.copy()
        self.scores = dict(zip(self.docs.values(), [.63, .46, .42, .33]))

    def supplement(self, query=None, order=()):
        return personal_context(query or self.query, self.docs, self.records, order, self.scores)

    def test_clear_practical_paraphrase_outside_ordinary_personal_peak(self):
        self.assertEqual(rank(self.query, self.docs, semantic=self.scores, selective=True), [])
        for q in (self.query, "我现在适合用公路车吗？", "旅行车适合我吗？", "我打算换车，有哪些限制要考虑？",
                  "Which bicycle should I choose?", "Would a touring bike work for me?"):
            with self.subTest(query=q):
                self.assertEqual(self.supplement(q), [1])

    def test_paraphrase_requires_a_strong_lead_among_distinct_visible_documents(self):
        self.scores[self.routine] = .56
        self.assertEqual(self.supplement(), [])
        self.scores[self.routine] = .63
        self.scores[self.docs[2]] = .55
        self.assertEqual(self.supplement(), [])
        self.scores[self.docs[2]] = .46
        self.docs[4] = self.docs[3]
        self.assertEqual(self.supplement(), [])

    def test_no_reopening_hidden_or_unscored_material(self):
        self.records.pop(1)
        self.assertEqual(self.supplement(), [])
        self.records[1] = self.routine
        self.scores.pop(self.docs[3])
        self.assertEqual(self.supplement(), [])
        self.scores.clear()
        self.assertEqual(self.supplement(), [])

    def test_intention_knowledge_and_other_peoples_choices_are_not_personal(self):
        for q in ("我想买折叠车。", "折叠车和旅行车怎么选？", "我想知道折叠车怎么选？",
                  "我应该如何理解折叠车的结构？", "我该怎么给朋友选折叠车？",
                  "我该如何查询折叠车的规格？", "How should I measure the wheelbase?",
                  "折叠车适合我朋友吗？", "I want a touring bike.", "How should I explain bicycles?"):
            with self.subTest(query=q):
                self.assertEqual(self.supplement(q), [])

    def test_no_override_of_explicit_recall_scope_corrections_or_freshness(self):
        for prefix in ("结合我的情况，", "上次讨论过，", "只考虑颜色，", "更正，我换了住处。",
                       "不考虑我的个人背景，", "按最新报价，"):
            with self.subTest(prefix=prefix):
                self.assertEqual(self.supplement(prefix + self.query), [])

    def test_weak_joint_match_needs_independent_subject_in_body_not_topic(self):
        q = "我想改善通勤，折叠车和旅行车该怎么选？"
        body = "平时通勤都要经过一段很长的石阶，每次只能自己把交通工具抬上去。"
        self.docs[1] = "通勤 " + body
        self.records[1] = body
        self.scores[self.docs[1]] = .57
        self.assertEqual(rank(q, self.docs, semantic=self.scores, selective=True), [])
        self.assertEqual(self.supplement(q), [1])
        self.records[1] = "平时更喜欢在家看书。"
        self.docs[1] = "通勤 " + self.records[1]
        self.scores[self.docs[1]] = .57
        self.assertEqual(self.supplement(q), [])

    def test_no_stale_or_ambiguous_facts_even_with_shared_subject(self):
        self.docs[1] = self.records[1] = "本周暂时只能使用折叠车"
        self.scores[self.docs[1]] = .59
        self.assertEqual(self.supplement(), [])
        self.docs[1] = self.records[1] = "日常骑折叠车"
        self.docs[2] = self.records[2] = "从不骑折叠车"
        self.scores.update({self.docs[1]: .59, self.docs[2]: .58})
        self.assertEqual(self.supplement(), [])

    def test_only_a_supplement_never_a_second_seed_or_an_overflow(self):
        self.assertEqual(self.supplement(order=[1]), [])
        self.assertEqual(self.supplement(order=[2]), [])
        self.docs[1] = self.records[1] = "习惯只骑折叠车"
        self.scores[self.docs[1]] = .57
        self.assertEqual(self.supplement(order=[2]), [1])
        self.assertEqual(self.supplement(order=[1, 2]), [])
        self.assertEqual(self.supplement(order=list(range(2, 10))), [])

    def test_self_decision_needs_a_subject_and_must_not_be_on_behalf_of_others(self):
        for q in ("我该怎么做？", "我该选哪个？", "帮我选一辆折叠车。",
                  "我想替别人选旅行车，怎么选？", "我想帮朋友买车，哪种更好？",
                  "我能知道旅行车的原理吗？", "不参考个人信息，我该选旅行车吗？",
                  "现在我该选旅行车吗？", "Should I choose for someone else?"):
            with self.subTest(query=q):
                self.assertEqual(self.supplement(q), [])

    def test_soft_matches_require_specific_words_and_proximity_to_the_peak(self):
        self.docs[1] = self.records[1] = "日常通勤需要骑折叠车过桥"
        self.scores[self.docs[1]] = .51
        self.assertEqual(self.supplement(), [1])
        self.assertEqual(self.supplement("我该选骑车通勤吗？"), [])
        self.scores[self.docs[3]] = .68
        self.assertEqual(self.supplement(), [])

    def test_semantic_peak_is_local_and_needs_personal_evidence(self):
        self.scores["另一个范围的文档"] = .98
        self.assertEqual(self.supplement(), [1])
        self.docs[1] = self.records[1] = "轻便的产品比较方便搬运"
        self.scores[self.docs[1]] = .63
        self.assertEqual(self.supplement(), [])
