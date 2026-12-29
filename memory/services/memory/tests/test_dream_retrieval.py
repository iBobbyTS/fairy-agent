import sqlite3
import unittest

from dream_rank import choose


class NotebookSelection(unittest.TestCase):
    def setUp(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row

        def row(name, text, kind="topic"):
            return db.execute("""SELECT ? AS id, ? AS title, ? AS normalized,
                                 ? AS content, ? AS kind, 10 AS at""",
                              (name, name, name.casefold(), text, kind)).fetchone()

        self.core = row("答复", "请用中文", "core")
        self.garden = row("园艺", "每周给薄荷浇水")
        self.travel = row("差旅", "先预约车票。\n" + "🌳" * 1190 + "璃海站")
        self.rows = [self.garden, self.travel, self.core]

    def test_global_preserves_whole_selected_rows_and_pins_core(self):
        result = choose(iter(self.rows), "之前的璃海站在哪里？")
        self.assertEqual(result, [self.core, self.travel])
        self.assertIs(result[1], self.travel)
        self.assertEqual(len(result[1]["content"]), 1200)
        self.assertEqual(choose(self.rows, "薄荷和车票"), [self.core, self.garden, self.travel])
        self.assertEqual(choose(self.rows, "手机电量"), [self.core])

    def test_global_default_includes_only_core_when_query_missing(self):
        for query in (None, "", "  "):
            with self.subTest(query=query):
                self.assertEqual(choose(self.rows, query), [self.core])
        self.assertEqual(choose(self.rows, "？！"), [self.core])

    def test_local_never_drops_an_entry_or_mutates_the_input(self):
        self.assertEqual(choose(self.rows, "差旅", local=True), [self.core, self.travel, self.garden])
        for query in (None, "手机电量", "请把车票翻译成英语"):
            self.assertCountEqual(choose(self.rows, query, local=True), self.rows)
        self.assertEqual(self.rows, [self.garden, self.travel, self.core])

    def test_translation_input_does_not_personalize_global_context(self):
        for query in ("请把“薄荷”翻译成英语。", "翻译：薄荷和车票", "Please translate 薄荷 into French"):
            with self.subTest(query=query):
                self.assertEqual(choose(self.rows, query), [self.core])
        self.assertEqual(choose(self.rows, "我之前怎么翻译薄荷的？"), [self.core, self.garden])
