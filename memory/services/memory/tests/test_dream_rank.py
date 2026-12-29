import unittest

from dream_rank import rank


class DreamRankTest(unittest.TestCase):
    def test_paraphrase_outranks_literal_partial_match(self):
        query = "如何降低登录延迟？"
        topics = {
            "appearance": "登录页使用深色模式",
            "timing": "登入响应时间要控制在两秒以内",
            "unrelated": "如何选择差旅酒店？",
        }
        self.assertEqual(rank(query, topics, mode="lexical"), ["appearance"])
        for mode in ("vector", "hybrid"):
            self.assertEqual(rank(query, topics, mode=mode), ["timing", "appearance"])

    def test_cross_language_without_shared_words_or_substring_leakage(self):
        topics = {
            "lodging": "出差时住公司指定的宾馆",
            "transport": "机场附近有地铁站",
            "substring": "hotelkeeper and hoteliers",
        }
        query = "Which HOTEL should we book?"
        self.assertEqual(rank(query, topics, mode="lexical"), [])
        self.assertEqual(rank(query, topics, mode="vector"), ["lodging"])
        self.assertEqual(rank(query, topics), ["lodging"])

    def test_complete_embeddings_do_not_double_count_a_dictionary_match(self):
        docs = {1: "hotel", 2: "住宿安排"}
        query = "宾馆"
        trained = {"hotel": .35, "住宿安排": .78}
        self.assertEqual(rank(query, docs, semantic=trained), [2])
        self.assertEqual(rank(query, docs, semantic=trained, selective=True), [2])
        self.assertIn(1, rank(query, docs))

    def test_hybrid_combines_project_name_and_concept(self):
        topics = {"name": "Orchid", "action": "revert", "both": "Orchid revert", "other": "Tulip"}
        query = "ＯＲＣＨＩＤ回滚"
        self.assertEqual(rank(query, topics, mode="lexical"), ["name", "both"])
        self.assertEqual(rank(query, topics, mode="vector"), ["action", "both"])
        self.assertEqual(rank(query, topics), ["both", "action", "name"])

    def test_only_lexical_channel_knows_arbitrary_names(self):
        topics = {"old": "玻璃、海岸", "current": "璃海计划改名", "璃海": "其他计划"}
        self.assertEqual(rank("璃海", topics, mode="vector"), [])
        self.assertEqual(rank("璃海", topics), ["current"])

    def test_rarity_and_tie_order_are_local_to_visible_topics(self):
        topics = {"z": "notes notes notes", "a": "notes", "rare": "cobalt"}
        self.assertEqual(rank("cobalt notes", topics), ["rare", "z", "a"])
        self.assertEqual(rank("cobalt notes", {"z": "notes", "rare": "cobalt"}), ["z", "rare"])

    def test_no_evidence_returns_nothing(self):
        for mode in ("lexical", "vector", "hybrid"):
            with self.subTest(mode=mode):
                self.assertEqual(rank("回滚", {}, mode=mode), [])
                topics = {"回滚": " ", "other": "我喜欢旅行", "空白": ""}
                for query in ("", "  ", "？！", "what should I do", "我喜欢什么？", "何时能回滚？"):
                    self.assertEqual(rank(query, topics, mode=mode), [], query)

    def test_invalid_mode_is_not_silently_treated_as_hybrid(self):
        with self.assertRaises(ValueError):
            rank("发布", {"a": "上线"}, mode="unknown")

    def test_personal_paraphrase_requires_a_clear_lead_and_full_coverage(self):
        docs = {0:"日常通勤乘坐轻轨", 1:"球场东门", 2:"打字", 3:"演讲"}
        scores = dict(zip(docs.values(), [.54, .28, .33, .42]))
        def result(q):
            return rank(q, docs, semantic=scores, selective=True)
        self.assertEqual(result("我的交通方式？"), [0])
        self.assertEqual(result("交通方式？"), [])
        scores[docs[1]] = .53
        self.assertEqual(result("我的交通方式？"), [])
        del scores[docs[1]]
        self.assertEqual(result("我的交通方式？"), [])

    def test_recall_accepts_joint_winner_not_ambiguous_or_missing_scores(self):
        docs = {0:"提过山谷里的石桥" + "".join(chr(0x5400+i) for i in range(140)),
                1:"林间小径", 2:"林间住所", 3:"山中牧场"}
        q = "我让你介绍两种结构时，石桥有什么特点？"
        scores = dict(zip(docs.values(), [.54, .49, .31, .28]))
        self.assertEqual(rank(q, docs, selective=True), [])
        self.assertEqual(rank(q, docs, semantic=scores, selective=True), [0])
        scores[docs[1]] = .53
        self.assertEqual(rank(q, docs, semantic=scores, selective=True), [])
        scores[docs[1]] = .49
        del scores[docs[2]]
        self.assertEqual(rank(q, docs, semantic=scores, selective=True), [])

    def test_first_person_new_request_is_not_personal_recall(self):
        docs = {0:"日常通勤乘坐轻轨", 1:"球场东门", 2:"打字", 3:"演讲"}
        scores = dict(zip(docs.values(), [.61, .28, .33, .42]))
        self.assertEqual(rank("我希望整理一份出行建议", docs, semantic=scores, selective=True), [])
        brief = "以下是我的需求。" + "请概括给定资料中的出行建议。"*6
        self.assertEqual(rank(brief, docs, semantic=scores, selective=True), [])
        self.assertEqual(rank("我的交通方式？", docs, semantic=scores, selective=True), [0])

    def test_clear_recall_cluster_excludes_an_unrelated_concept_not_a_literal_anchor(self):
        docs = {0:"湖畔项目的存储方案", 1:"旧硬盘的数据落盘故障", 2:"湖畔项目 存储"}
        scores = dict(zip(docs.values(), [.83, .38, .5]))
        query = "上次湖畔项目选用什么存储"
        self.assertEqual(set(rank(query, docs, semantic=scores, selective=True)), {0,2})
        scores.pop(docs[2])
        self.assertIn(1, rank(query, docs, semantic=scores, selective=True))

    def test_quantity_is_not_a_subject_and_brand_alone_is_not_personal_context(self):
        docs = {0: "还有一个旧音箱", 1: "M918 设备配件", 2: "有一个卧室"}
        weak = {v: .25 for v in docs.values()}
        self.assertEqual(rank("还有一个M918", docs, semantic=weak, selective=True), [1])
        docs = {0: "在手机上无法使用 Maple 邮箱，平时改用网页端处理来信"}
        self.assertEqual(rank("Maple 系列语言模型和我最近做的事情有什么关联？", docs,
                              semantic={docs[0]:.42}, selective=True), [])

    def test_additional_number_is_not_enough_to_identify_an_old_object(self):
        docs = {1: "设备 8910 有两个插槽", 2: "旧订单 8910"}
        self.assertEqual(rank("另外一台8910", docs, selective=True), [])
        self.assertIn(1, rank("上次设备8910", docs, selective=True))

    def test_reference_to_this_task_rejects_close_competing_backgrounds(self):
        docs = {0:"夜间火车选择卧铺",1:"短途出行乘坐城际列车",2:"报销",3:"发票"}
        scores = dict(zip(docs.values(), [.73,.71,.31,.30]))
        query = "我这个异地交通的需求怎么办？"
        self.assertEqual(rank(query,docs,semantic=scores,selective=True), [])
        scores[docs[1]] = .45
        self.assertEqual(rank(query,docs,semantic=scores,selective=True), [0])

    def test_weak_task_overlap_yields_to_explicit_recall_or_missing_vectors(self):
        docs = {i:f"旅行预算 酒店编号 {i}" for i in range(10)}
        docs[10] = "研究海边住宅的采光和保温，准备做数据分析与验证"
        q = "怎么测试项目的数据分析结果是否正确，哪些方案能用"
        self.assertIn(10, rank(q, docs, selective=True))
        scores = {v:.35 for v in docs.values()}
        self.assertNotIn(10, rank(q, docs, selective=True, semantic=scores))
        self.assertIn(10, rank("之前" + q, docs, selective=True, semantic=scores))
