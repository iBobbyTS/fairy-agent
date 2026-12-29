"""Retrospective queries should recover a subject, not every similar conversation."""
import unittest

from dream_rank import expand_context, focus_terms, recalling


class Recollection(unittest.TestCase):
    def test_source_qualifiers_are_not_search_criteria(self):
        for text in ("那次展会我约了谁？只按当时说的回答。", "上回去码头的行程，只按那次记录。",
                     "只按我之前提到的原话回答"):
            self.assertFalse(focus_terms(text), text)
        self.assertIn("预算", focus_terms("上次装修只按预算选"))
        self.assertIn("预算", focus_terms("只按当时的预算筛选"))

    def test_questions_about_a_prior_artifact_not_generic_new_tasks(self):
        for text in ("那份租房协议里，谁负责维修？", "那张表里原定了哪些项目？",
                     "那段发给承包商的通知中，我要求对方怎么回复？", "上回的灯光设置呢？"):
            self.assertTrue(recalling(text), text)
        for text in ("帮我写一份租房协议。", "把那份通知翻译成英语", "那台设备应该怎么买？",
                     "在新的表里加上回收金额。", "如果那份协议里没有写期限怎么办？"):
            self.assertFalse(recalling(text), text)

    @staticmethod
    def expand(query, entries):
        records = {i: text for i, (text, _, _) in enumerate(entries)}
        scores = {text: score for text, score, _ in entries}

        def sources(i):
            return {(entries[i][2], "main", 1): 1}
        return expand_context(query, records, records, {0, 2}, {1}, list(records), scores, sources)

    def test_another_threads_topic_echo_does_not_identify_the_object(self):
        entries = [("曾咨询花园灌溉设备的供水路径", .74, "south"),
                   ("花园灌溉用雨水桶", .69, "south"),
                   ("曾询问阳台设备的供电方式", .71, "north")]
        query = "当时花园灌溉设备怎么供水？"
        self.assertEqual(self.expand(query, entries), [0, 1])
        # The topic-only hit may lead on semantic similarity. Rank position
        # must not turn its thread into the identity of the requested device.
        reordered = [entries[2], entries[1], entries[0]]
        self.assertEqual(self.expand(query, reordered), [1, 2])
        self.assertIn(2, self.expand("当时怎么比较花园灌溉设备与阳台设备？", entries))

    def test_expansion_cannot_discard_a_strong_seed_from_the_same_observation(self):
        records = {0: "曾比较展柜制冷和冰柜运费", 1: "之前要求低温配送，上限八度。",
                   2: "还需要确认装车时间。"}

        def links(i):
            message = 2 if i == 2 else 1
            return {("shipping", "main", message): message}

        result = expand_context("上次比较展柜制冷和冰柜运费时，有哪些配送约束？",
                                records, records, {0, 2}, {1}, [0, 1],
                                dict(zip(records.values(), [.78, .75, .49])), links,
                                nearby=lambda *args: [(1, 1), (2, 2)])
        self.assertEqual(set(result), {0, 1, 2})

    def test_other_threads_can_corroborate_multiple_specific_terms(self):
        entries = [("我考虑扩大温室供热面积", .78, "plans"),
                   ("温室供热使用燃气", .69, "equipment"),
                   ("隔壁车库供热有故障", .65, "garage")]
        self.assertEqual(self.expand("当时温室供热面积想怎么扩大？", entries), [0, 1])
