import unittest

from dream_rank import choose


def topic(name, text, *, at=1):
    return dict(id=name, title=name, normalized=name.casefold(), kind="topic",
                at=at, content=text)


class DreamRankTest(unittest.TestCase):
    def test_distinct_matches_beat_repetition_or_recency(self):
        appearance = topic("登录页", "登录 登录 登录，使用深色模式", at=20)
        timing = topic("性能", "登入响应时间要控制在两秒以内")
        unrelated = topic("差旅", "如何选择酒店")
        self.assertEqual(choose([appearance, unrelated, timing], "如何降低登录延迟？"),
                         [timing, appearance])

    def test_fullwidth_name_next_to_han_and_cross_language_action(self):
        both = topic("运维", "Orchid revert")
        name = topic("Orchid", "采用新版布局")
        other = topic("Orchidarium", "仅用作展览")
        self.assertEqual(choose([other, name, both], "ＯＲＣＨＩＤ回滚"), [both, name])

    def test_english_matches_a_whole_word_not_a_substring(self):
        lodging = topic("差旅", "出差时住公司指定的宾馆")
        other = topic("Note", "hotelkeeper and hoteliers")
        self.assertEqual(choose([other, lodging], "Which HOTEL should we book?"), [lodging])

    def test_han_pairs_never_cross_boundaries(self):
        rows = [topic("玻璃", "海岸"), topic("景点", "玻璃、海岸"), topic("游记", "璃海观景台")]
        self.assertEqual(choose(rows, "之前提过的璃海"), [rows[2]])

    def test_title_then_recency_break_equal_scores_stably(self):
        title = topic("露营", "自备水壶")
        other = topic("行程", "露营")
        recent = topic("装备", "露营", at=9)
        older = topic("周末", "露营")
        tied = topic("假期", "露营")
        rows = [older, tied, recent, other, title]
        self.assertEqual(choose(rows, "露营"), [title, recent, older, tied, other])

    def test_speech_fillers_and_bare_quantities_are_not_evidence(self):
        rows = [topic("偏好", "用户喜欢旅行"), topic("设备", "还有一台 8910"),
                topic("note", "I like what you do")]
        for query in ("我喜欢什么？", "还有一台8910", "What should I do?", "？！"):
            with self.subTest(query=query):
                self.assertEqual(choose(rows, query), [])
