"""Identity ties are live, scoped evidence, not a persistent cross-project graph."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from dreams import DAY, DreamStore


class SubjectEvidence(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.items = []
        self.store = DreamStore(Path(folder) / "id.db", self.generate)

    def add(self, text, kind="fact", thread="studio", branch="main", assistant=False):
        index = len(self.items) + 1
        self.items.append(dict(key=f"item{index}", kind=kind, text=text, refs=[str(index)], topic="记录"))
        self.store.request("chat", "ingest", dict(threadId=thread, branchId=branch, scope="unfiled",
                           eventId=str(index), messageId=index, at=index, user="" if assistant else text,
                           assistant=text if assistant else ""))

    def generate(self, _, payload):
        if payload["space"] == "chat:global":
            return {"select": [c["ref"] for c in payload["changes"]]}
        return {"items": self.items}

    def close_day(self, *scores):
        self.assertEqual(self.store.run_due(DAY), 0)
        if scores:
            self.store.embeddings = Mock()
            values = {"记录 " + row["text"]: score for row, score in zip(self.items, scores, strict=True)}
            self.store.embeddings.scores.side_effect = lambda q, docs: {d: values[d] for d in docs}

    def view(self, query):
        out = self.store.request("chat", "context", dict(query=query, scope="unfiled"))
        return "\n".join(r["text"] for r in out["dreams"])

    def test_unique_alias_supplies_subject_and_only_requested_attribute(self):
        self.add("主机 AX17 的别名是「海风」。")
        self.add("AX17 的备份周期是每周三。", thread="operator")
        self.add("AX17 的采购预算是一千元。")
        self.add("AX170 的备份周期是每周日。", thread="other")
        self.close_day(.81, .35, .34, .33)
        query = "我之前说海风的备份周期是什么？"
        view = self.view(query)
        self.assertIn("每周三", view)
        self.assertNotIn("每周日", view)
        self.assertNotIn("采购", view)
        self.store.request("chat", "update", dict(space="chat:global", key="item1", action="mute"))
        self.assertNotIn("每周三", self.view(query))

    def test_ambiguous_alias_does_not_choose_a_machine(self):
        self.add("主机 AX17 的别名是「海风」。")
        self.add("主机 AX18 的别名是「海风」。", thread="other")
        self.add("AX17 的备份周期是每周三。")
        self.close_day(.81, .81, .26)
        answer = self.view("之前说海风的备份周期是什么？")
        self.assertIn("AX17", answer)
        self.assertIn("AX18", answer)
        self.assertNotIn("每周三", answer)

    def test_no_inferred_link_from_unsupported_alias(self):
        self.add("主机 AX17 的别名是「海风」。", assistant=True)
        self.add("AX17 的备份周期是每周三。")
        self.close_day(.87, .23)
        self.assertNotIn("每周三", self.view("我之前说海风的备份周期是什么？"))

    def test_explicit_names_disambiguate_parallel_proposals_without_hiding_comparisons(self):
        self.add("「Orchid」方案由前台分派，后勤负责装车。", "episode")
        self.add("「Cedar」方案由值班员分派，仓库负责装车。", "episode", branch="alternative")
        self.close_day(.74, .79)
        one = self.view("之前「Orchid」方案谁分派、谁装车？")
        self.assertIn("前台", one)
        self.assertNotIn("值班员", one)
        both = self.view("之前「Orchid」和「Cedar」两套方案分别谁分派？")
        self.assertIn("前台", both)
        self.assertIn("值班员", both)
        self.assertIn("不同来源", self.view("之前那个分派方案谁负责装车？"))

    def test_similar_models_in_different_locations(self):
        self.add("北馆的 K17 投影仪灯泡是冷白色。")
        self.add("南馆的 K17 投影仪灯泡是暖白色。", thread="other")
        self.close_day(.72, .80)
        result = self.view("我之前说北馆的 K17 投影仪用什么灯泡？")
        self.assertIn("冷白色", result)
        self.assertNotIn("暖白色", result)

    def test_implicit_constraint_is_only_from_visible_durable_context(self):
        self.add("我日常出行得扛车上六楼。")
        self.add("我周末看电影。")
        self.add("日常喜欢陶艺。")
        self.add("我通常喝茶。")
        self.close_day(.63, .32, .29, .28)
        self.assertIn("六楼", self.view("我该选公路车还是折叠车？"))
        self.assertNotIn("六楼", self.view("公路车和折叠车有什么区别？"))
        self.store.request("chat", "update", dict(space="chat:global", key="item1", action="mute"))
        self.assertNotIn("六楼", self.view("我该选公路车还是折叠车？"))

    def test_model_number_cannot_join_two_instances_but_a_location_can(self):
        self.add("书房的 Z54 叫雾松，贴了雪花。")
        self.add("雾松的电源是 90W。", "state")
        self.add("实验室的 Z54 叫胡杨，贴了月牙。")
        self.add("胡杨的电源是 65W。", "state")
        self.close_day(.78, .79, .64, .34)
        which = self.view("我实验室的 Z54 电源是多少？")
        self.assertIn("65W", which)
        self.assertNotIn("90W", which)
        both = self.view("我之前那台 Z54 的电源是多少？")
        self.assertIn("65W", both)
        self.assertIn("90W", both)

    def test_project_title_and_short_name_bind_a_variant_not_another_project(self):
        self.add("《湖畔》是我们的课程，简称秋声。")
        self.add("秋声入门班教材是 A 册。", "decision")
        self.add("秋声高级班教材是 B 册。", "decision")
        self.add("《湖滨》入门班教材是 C 册。", "decision")
        self.close_day(.63, .31, .70, .74)
        result = self.view("我之前说《湖畔》入门班教材是哪册？")
        self.assertIn("A 册", result)
        self.assertNotIn("B 册", result)
        self.assertNotIn("C 册", result)

    def test_translation_does_not_send_personal_facts_to_query_embeddings(self):
        self.add("我在山泉广场经营小摊。")
        self.close_day(.82)
        self.assertFalse(self.view("请把“山泉广场在车站旁边”翻译成法语。"))
        self.store.embeddings.scores.assert_not_called()
        self.assertIn("小摊", self.view("上次我在山泉广场做什么？"))

    def test_identical_rendering_does_not_delete_either_source(self):
        for thread in ("studio", "park"):
            self.add("港口工作站每周三维护。", thread=thread)
        self.close_day(.88, .88)
        self.assertEqual(self.view("上次港口工作站何时维护？").count("周三"), 1)
        items = self.store.request("chat", "list", dict(space="chat:global", page=1, query="港口"))["items"]
        self.assertEqual(len(items), 2)
        self.assertEqual({r["sources"][0]["threadId"] for r in items}, {"studio", "park"})

    def test_classifier_is_not_an_identity_and_question_does_not_displace_a_decision(self):
        self.add("维修间的冷柜 F23 叫冬雪。")
        self.add("过道还有一台冷柜 F23 叫冬阳。")
        self.add("冬雪每天巡检三次。", "state")
        self.add("冬阳每天巡检两次。", "state")
        self.add("曾询问冬阳每天巡检一次是否可行。", "episode")
        self.close_day(.58, .78, .23, .32, .70)
        reply = self.view("我之前那台冷柜 F23 每天巡检几次？")
        self.assertIn("三次", reply)
        self.assertIn("两次", reply)
        self.assertNotIn("一次", reply)

    def test_shared_nickname_is_not_a_cross_project_join(self):
        self.add("《江上》内部简称白帆。")
        self.add("《海边》内部简称白帆。")
        self.add("白帆的印刷数量是八十份。", "decision")
        self.close_day(.76, .48, .69)
        self.assertNotIn("八十份", self.view("之前《江上》的印刷数量是多少？"))
