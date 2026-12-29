import unittest

from dream_rank import correction_masks, superseded


def hidden(query, title, text, *, at=10, changed=11):
    row = dict(id=1, title=title, content=text, kind="core", at=at,
               normalized=title.casefold())
    corrections = [(changed, mask) for mask in correction_masks(query)]
    return superseded(row, corrections)


class RecentCorrections(unittest.TestCase):
    def test_only_newer_corrections_can_mask_an_entry(self):
        for query in ("预算改为八千。", "请忘掉我的预算。"):
            with self.subTest(query=query):
                self.assertTrue(hidden(query, "项目预算", "上限五千"))
                self.assertFalse(hidden(query, "项目预算", "上限五千", changed=10))
                self.assertFalse(hidden(query, "项目预算", "上限五千", changed=9))

    def test_short_subject_does_not_mask_an_unrelated_replacement_value(self):
        query = "更正，红杉周报改为周五交。"
        self.assertTrue(hidden(query, "工作安排", "红杉周报周三交"))
        self.assertFalse(hidden(query, "工作安排", "红杉设计稿周五交"))

    def test_separate_assertions_do_not_absorb_the_following_question(self):
        query = "请忘记我的住址。更正：海岛采风改为周一。画册封面怎么做？"
        self.assertTrue(hidden(query, "资料", "称呼小李。用户目前住在南湖"))
        self.assertTrue(hidden(query, "日程", "海岛采风原计划定在周五"))
        self.assertFalse(hidden(query, "设计", "画册封面采用小楷"))

    def test_home_change_does_not_mask_another_person_or_office(self):
        for query in ("我搬到苏州了。", "I now live in Paris", "Please forget my home address. What font?"):
            with self.subTest(query=query):
                self.assertTrue(hidden(query, "个人", "用户目前住在南京"))
                self.assertTrue(hidden(query, "居住地", "南京"))
                self.assertFalse(hidden(query, "家人", "父母住在南京"))
                self.assertFalse(hidden(query, "办公地点", "公司位于南京"))

    def test_forget_respects_word_boundaries_and_case(self):
        query = "Please forget my Orchid."
        self.assertTrue(hidden(query, "项目", "ＯＲＣＨＩＤ正在维护"))
        self.assertFalse(hidden(query, "Garden", "orchids are in bloom"))

    def test_questions_hypotheses_and_translations_are_not_corrections(self):
        for query in ("假如我搬到南湖。海岛采风改为周一合适吗？", "What if I moved to Paris?",
                      "翻译：预算改为八千。", "Translate: Please forget my home address.", "", "改成" * 401):
            with self.subTest(query=query):
                self.assertEqual(correction_masks(query), [])
