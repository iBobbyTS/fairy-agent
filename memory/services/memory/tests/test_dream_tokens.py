import hashlib
import unittest
from pathlib import Path

import dream_tokens


class DreamTokensTest(unittest.TestCase):
    def test_official_deepseek_v4_tokenizer(self):
        path = Path(dream_tokens.__file__).with_name("tokenizer") / "tokenizer.json"
        self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(),
                         "8f9f37ca37fdc4f5fd36d5cf4d3b0e8392edb4e894fd10cc0d70b4957c8633cf")

    def test_raw_text_without_chat_framing(self):
        for text, expected in (
            ("", 0),
            ("Hello, world!", 4),
            ("今天的天气真不错。", 5),
            ("def add(a, b):\n    return a + b\n", 12),
            ("🧑🏽‍💻 １２３4567", 12),
            ("e\u0301é", 3),
            ("<｜begin▁of▁sentence｜>你好<｜end▁of▁sentence｜>", 3),
        ):
            with self.subTest(text=text):
                self.assertEqual(dream_tokens.count(text), expected)
