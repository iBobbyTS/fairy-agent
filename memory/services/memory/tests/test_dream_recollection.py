"""The model interprets corrections; retrieval does not guess which whole article to hide."""
from pathlib import Path
import tempfile
import unittest

from dreams import DreamStore


class Recollection(unittest.TestCase):
    def test_questions_and_corrections_do_not_remove_the_rest_of_main(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "notebook"
        store = DreamStore(path, None)
        text = "在南京生活，家人住在苏州，通常使用中文。"
        store.request("chat", "update", dict(space="chat:global", action="save", title="main", content=text))
        for question in ("我搬到苏州了。", "更正：我搬家了。", "假如我搬家呢？", "翻译：我的住址变了"):
            value, = store.request("chat", "context", dict(scope="unfiled", query=question))["dreams"]
            self.assertEqual(value["text"], "【main】" + text)

    def test_main_is_a_reserved_title_and_empty_main_never_costs_context(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "notebook"
        store = DreamStore(path, None)
        topic = dict(space="chat:unit:home", action="save", title="摄影", content="使用长焦")
        store.request("chat", "update", topic)
        current = lambda: store.request("chat", "context", {"scope":"home"})["dreams"][0]["text"]
        self.assertEqual(current(), "【摄影】使用长焦")
        store.request("chat", "update", dict(topic, title="MAIN", content="中文优先"))
        self.assertEqual(current(), "【main】中文优先" + chr(10) + "【摄影】使用长焦")
        store.request("chat", "update", dict(space=topic["space"], action="forget", title="main"))
        self.assertEqual(current(), "【摄影】使用长焦")
        items = store.request("chat", "list", dict(space=topic["space"], query=""))["items"]
        self.assertEqual([(i["title"],i["content"]) for i in items], [("main",""),("摄影","使用长焦")])
