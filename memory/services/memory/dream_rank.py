"""Lexical and semantic retrieval with a local bilingual fallback."""

import math
import re
from collections import Counter
from unicodedata import normalize


# Each row names one vector dimension followed by its alternate expressions.
# Keep generic intent (e.g. "I prefer", "how do I") out of the concept space.
_CONCEPTS = (
    "release|releasing|rollout|go live|上线|发布|发版|投产",
    "deployment|deploy|deploying|部署|布署",
    "rollback|roll back|revert|回滚|回退|退回旧版",
    "backup|back up|备份|备份副本",
    "restore|recovery|还原|恢复数据|数据恢复",
    "migration|migrate|迁移|搬迁",
    "database|databases|db|数据库|资料库",
    "storage|persistence|持久化|存储|落盘",
    "cache|caching|缓存|快取",
    "latency|response time|响应时间|延时|延迟|时延",
    "performance|性能|效能",
    "crash|crashes|crashed|闪退|崩溃",
    "outage|downtime|宕机|停机|服务中断",
    "bug|bugs|defect|缺陷|程序错误",
    "fix|repair|修复|修补",
    "authentication|auth|身份验证|身份认证|鉴权",
    "login|log in|sign in|signin|登录|登入",
    "permission|permissions|authorization|权限|授权",
    "notification|notifications|notify|提醒|通知",
    "search|retrieval|lookup|查找|检索|搜索|搜寻",
    "interface|ui|界面|介面",
    "dark mode|dark theme|深色模式|深色主题|暗色模式|夜间模式",
    "mobile|smartphone|手机|移动端",
    "computer|pc|电脑|计算机",
    "network|networking|网络|网路",
    "email|e-mail|电子邮件|邮件|电邮",
    "document|documentation|docs|文档|说明书",
    "summary|summarize|recap|摘要|总结|概述|小结",
    "concise|brief|succinct|简短|简洁|精简|言简意赅",
    "deadline|due date|到期日|截止日期|截止时间|最后期限",
    "meeting|meetings|会议|开会|例会",
    "schedule|calendar|日程|排期|时间表",
    "vacation|holiday|休假|假期|度假",
    "travel|trip|旅游|旅行|出行",
    "flight|flights|airfare|机票|航班|乘飞机|坐飞机",
    "train|railway|火车|铁路|列车",
    "subway|metro|地铁|地铁站|捷运",
    "taxi|cab|出租车|打车|计程车",
    "hotel|hotels|lodging|accommodation|住宿|宾馆|旅馆|酒店",
    "restaurant|restaurants|餐馆|餐厅|饭馆",
    "beverage|drink|drinks|饮品|饮料",
    "coffee|咖啡",
    "tea|茶叶|喝茶|红茶|绿茶",
    "vegetarian|meatless|素食|吃素|不吃肉",
    "allergy|allergies|allergic|过敏|敏感源",
    "exercise|workout|fitness|健身|锻炼|运动",
    "cycling|bicycle|bike|骑行|单车|自行车",
)
_ALIASES = {word: row[0] for row in (line.split("|") for line in _CONCEPTS) for word in row}


def _phrases(ascii_words):
    words = (word for word in _ALIASES if word.isascii() == ascii_words)
    return "|".join(map(re.escape, sorted(words, key=len, reverse=True)))


# English words may touch Han characters, but must not be substrings of other words.
_PHRASES = re.compile(rf"{_phrases(False)}|(?<![a-z0-9])(?:{_phrases(True)})(?![a-z0-9])")
_HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\U00020000-\U000323af]+")
_WORDS = re.compile(r"[^\W_]+")
_STOP = set("""a an and are as at be by can could do does for from have how i in is it me my of on
    or our please should that the this to was we what when where which who why will with would you your""".split())
_FILLER = re.compile("什么|怎么|如何|哪些|哪个|是否|可以|需要|现在|之前|这个|那个|我的|我们|你们|用户|请问|一下|喜欢|偏好|帮我|能否")


def _concepts(text):
    return {_ALIASES[m[0]] for m in _PHRASES.finditer(text)}


def _keywords(text):
    # No segmentation dependency: use adjacent Han pairs, never across punctuation.
    terms = set(_WORDS.findall(_HAN.sub(" ", text)))
    for run in _HAN.findall(_FILLER.sub(" ", text)):
        terms.update(run[i:i + 2] for i in range(len(run) - 1))
    return terms - _STOP


def _scores(query, documents, extract):
    """Cosine of binary term vectors weighted by smoothed inverse topic frequency."""
    wanted = extract(query)
    if not wanted:
        return {}
    vectors = {name: extract(text) for name, text in documents.items()}
    frequency = Counter(term for terms in vectors.values() for term in terms)
    squared = {term: (1 + math.log((1 + len(vectors)) / (1 + frequency[term]))) ** 2
               for term in frequency.keys() | wanted}

    def weight(terms):
        return math.fsum(squared[t] for t in terms)

    norm = weight(wanted)
    return {name: weight(shared) / math.sqrt(norm * weight(terms))
            for name, terms in vectors.items() if (shared := wanted & terms)}


def _normalized(text):
    return normalize("NFKC", text).casefold()


def document(row):
    # Never expose the stable key: it can contain the previous value.
    return (row["topic"] + " " + row["text"]).strip()


_PERSONAL = re.compile(r"结合我|根据我|考虑我|我的情况|我自身|适合我的|我最近|based on my|in my case", re.I)


_TAILORED = re.compile(r"结合我|根据我|考虑我|我的情况|我自身|based on my|in my case", re.I)


def personal_subject(query, anchor):
    """An explicit request to apply personal context still needs a named subject."""
    if not _TAILORED.search(query):
        return set()
    return {term for term in _keywords(_normalized(query)) & _keywords(_normalized(anchor))
            if term.isalpha() and len(term) >= 5}


def same_subject(terms, text):
    # Allow short word-form extensions, not arbitrary substring matches.
    return any(word.isalpha() and len(word) >= 5 and abs(len(term) - len(word)) <= 3
               and (term.startswith(word) or word.startswith(term))
               for word in _keywords(_normalized(text)) for term in terms)


def _peak(query, topics, lexical, semantic, unique, history):
    # A long brief can mention “my ...” without asking for personal context.
    personal = len(query) <= 64 and re.search(
        r"我的|我(?:在|用|住|常|是|有|从|去|习惯|喜欢)|\b(?:my|where do i|what do i)\b", query)
    if len(unique) < 4 or not (personal or history or _PERSONAL.search(query)):
        return None
    first, second = sorted(unique, key=semantic.get, reverse=True)[:2]
    # A unique agreement across both channels needs less separation than a
    # paraphrase alone. Only explicit retrospection gets the smaller margin.
    margin = .09
    if history and lexical:
        winner = max(lexical.values())
        if {topics[k] for k, v in lexical.items() if v == winner} == {first}:
            # Both channels independently agree, and no second document
            # reaches even the weak-match band. Still reject near ties.
            if semantic[first] >= .50 and semantic[second] < .50 and semantic[first] - semantic[second] >= .02:
                return first
            margin = .04
    if semantic[first] >= .52 and semantic[first] - semantic[second] >= margin:
        return first
    return None


def rank(query: str, topics: dict[str, str], *, mode="hybrid", semantic=None, selective=False) -> list[str]:
    """Rank individual records. External scores are keyed by exact authorized text."""
    if mode not in ("lexical", "vector", "hybrid", "embedding"):
        raise ValueError("unknown ranking mode")
    if not query.strip() or not topics:
        return []
    query = _normalized(query)
    documents = {name: _normalized(text) for name, text in topics.items() if text.strip()}
    scores = Counter()
    # A quantifier in a short follow-up ("another one") is not a shared
    # subject. Keep candidate selection for consolidation independent.
    subject = re.sub(r"^(?:还有|另外|再加|以及)(?:一个|一台|一件|一种)?", "", query) if selective and mode == "hybrid" else query
    if subject != query and subject.strip(" 。.").isdigit():
        # An added bare number could denote a count, model, price, or another
        # device. Matching it cannot establish identity across conversations.
        return []
    if selective and mode == "hybrid" and not semantic and recalling(query):
        subject = _RECALL_FILLER.sub(" ", subject)
    lexical = _scores(subject, documents, _keywords) if mode in ("lexical", "hybrid") else {}
    scores.update(lexical)
    # A complete semantic index already covers paraphrases and translations.
    # Preserve local bilingual recall for missing or partial indexes only.
    unique = {topics[k] for k in documents} if semantic and mode == "hybrid" else set()
    complete = bool(unique) and unique <= semantic.keys()
    if mode == "vector" or (mode == "hybrid" and not complete):
        scores.update(_scores(query, documents, _concepts))
    history = recalling(query) if selective else False
    peak = _peak(query, topics, lexical, semantic, unique, history) if selective and complete else None
    if semantic and mode in ("embedding", "hybrid"):
        for name in documents:
            similarity = semantic.get(topics[name], 0)
            if similarity >= 0.58:
                scores[name] += (similarity - 0.5) * 1.5
            elif topics[name] == peak or (similarity >= 0.50 and scores[name] and _PERSONAL.search(query)):
                # Clear personal match, or a weaker score backed by lexical evidence.
                scores[name] += (similarity - 0.45) * 1.5
    if selective and unique:
        # Partial indexes do not provide a reliable margin.
        best = max(map(semantic.get, unique)) if complete else 0
        if history and _CURRENT_REFERENCE.search(query) and complete:
            # A request about *this* task is not a request to pick among several
            # plausible histories. In a tie require independent literal support.
            literal = max(lexical.values(), default=0)
            for name in list(scores):
                agreement = topics[name] == peak and (not literal or lexical.get(name, 0) == literal)
                if not agreement and lexical.get(name, 0) < .15:
                    del scores[name]
        elif history and best >= .68:
            for name in list(scores):
                if semantic[topics[name]] < best - .12 and lexical.get(name, 0) < .18:
                    del scores[name]
        elif not (history or _FOLLOW_UP.search(query)):
            # A weak echo of the subject is not a reason to personalize a new task.
            continuation = query.startswith(("还有", "以及", "另外呢", "what about ", "and what "))
            personal = _PERSONAL.search(query)
            threshold = .50 if personal else .65
            # Only a direct request to apply personal background may lower the
            # cutoff for a named subject. A recent brand mention is not enough.
            tailored = _TAILORED.search(query)
            explicit = _keywords(query) if complete and tailored else set()
            # A description supplied in the question is not a lookup of a
            # previous personal fact. Require more than an embedding alone.
            describing = re.search(r"我的[^，。！？,?]{1,12}是|\bmy [^,.?]{1,24} is\b", query)
            for name in list(scores):
                value = semantic.get(topics[name])
                if describing and not personal and not lexical.get(name) and value is not None and value < threshold:
                    del scores[name]
                    continue
                if explicit and value >= .45 and value >= best - .05 and any(
                        len(term) >= 5 for term in explicit & _keywords(documents[name])):
                    scores[name] += .10
                    continue
                if continuation and value is not None and value >= .60 and lexical.get(name):
                    continue
                if value is not None and value < threshold and topics[name] != peak and lexical.get(name, 0) < .15:
                    del scores[name]
            if (complete and not personal and len(query) <= 40 and len(scores) > 1
                    and not re.search(r"[?？,，、]|和|或|与|比较|对比|分别|两|多个|\b(and|or|compare|both)\b", query)
                    and re.match(
                    r"我(?:想|要|准备|打算)|i (?:want|plan|intend) to\b", query)):
                # Short intentions often match multiple machines or project versions.
                # One corroborated match, not all the alternatives, is useful here.
                supported = [k for k in scores if lexical.get(k) and semantic[topics[k]] >= best - .05]
                if supported:
                    first = max(supported, key=scores.get)
                    scores = Counter({first: scores[first]})
    floor = max(0.075, max(scores.values(), default=0) * 0.28) if selective else 0
    return sorted((name for name in documents if scores[name] and scores[name] >= floor),
                  key=scores.get, reverse=True)


_ONLY = re.compile(r"(?:只考虑|只按|仅考虑|仅限于|只从|仅从|only consider |based solely on )"
                   r"([^，,。；;！？!?\n]{2,100})", re.I)


# A restriction on the source ("only what I said then") is not a topic.
_SOURCE_ONLY = re.compile(
    r"(?:我(?:们)?)?(?:当时|那次|上次|上回|之前|以前)(?:我(?:们)?)?(?:说|讲|提到|写|留|讨论|记录)?"
    r"过?的?(?:原话|记录|内容|说法|描述)?来?(?:回答|回忆|还原|记|说|写|整理)?"
)


def literal_task(query):
    """A quoted passage to transform is not a lookup about its subject."""
    if not query or _PERSONAL.search(query) or recalling(query):
        return False
    return bool(re.fullmatch(
        r'(?:请|帮我|请帮我)?(?:把|将)?\s*[“「"]([^”」"]{1,600})[”」"]\s*'
        r'(?:翻译?成|译成|翻译为|改写成)(?:[A-Za-z -]{2,24}|[\u3400-\u9fff]{1,6}[语文])[。.!！]?', query.strip()))


def focus_terms(query):
    """When the user limits decision criteria, omit preferences about other criteria."""
    match = _ONLY.search(_normalized(query))
    if not match:
        return set()
    focus = re.split(r"不考虑|不看|排除|不要| excluding | not ", match[1])[0]
    if _SOURCE_ONLY.fullmatch(focus.strip()):
        return set()
    return _keywords(focus) | _concepts(focus)


def outside_focus(row, focus):
    if not focus or row["kind"] == "core":
        return False
    text = _normalized(row["text"])
    return not focus.intersection(_keywords(text) | _concepts(text))


_RECALL = re.compile(r"以前|过往|之前|上次|当时|那次|原来|[我还]记得|提过|问过|谈过|说过|讨论过|我(?:提到|举的|描述|设想|讨论|提的|讲过|(?:拿来|用来|当初)?(?:比较|对比|挑选|列出)的)|"
                     r"我那个[^，。！？,]{1,40}(?:需求|要求|场景)|我[^。！？]{1,60}[，,]是(?:想|为了)(?:[^。！？]{0,40})(?:什么|哪)|"
                     r"我(?:们)?(?:请你|让你|找|问|比较|挑选|考虑|查阅|研究)[^。！？\n]{1,60}时[，, ]|\bwhen (?:i|we) (?:asked|discussed)|"
                     r"\b(?:earlier|previously|last time|remember|did (?:i|we)|my previous)\b", re.I)


_CURRENT_REFERENCE = re.compile(r"我这个[^，。！？,]{1,40}(?:需求|要求|场景)|\bthis (?:requirement|scenario) of mine\b", re.I)


# A question about the contents of a particular prior artifact, not a
# request to create or transform one, or a hypothetical scenario.
_ARTIFACT_QUESTION = re.compile(
    r"(?:^|[。！？；]\s*)那[封份张段条篇本场次][^，。！？；\n]{0,42}?(?:里|中)"
    r"[^。！？；\n]{0,90}(?:谁|哪|什么|多少|怎么|如何|是否|几[天个点项次])"
)


def recalling(query):
    """Past scenarios are evidence of earlier discussion, not standing instructions."""
    return bool(_RECALL.search(query) or _CURRENT_REFERENCE.search(query) or _ARTIFACT_QUESTION.search(query)
                or re.search(r"(?:^|[，。！？ ])上回", query))


_FOLLOW_UP = re.compile(r"待办|未决|继续|\b(?:pending|todo|follow up)\b", re.I)


_RECALL_FILLER = re.compile(r"上次|当时|举例|提到|曾经|询问|谈过|说过|问过|举的|那次|提过|还记得")


_ROLES = re.compile(r"分工|职责|哪边|哪一方|谁|\b(?:roles?|which side|who)\b", re.I)
_RELATION = re.compile(
    _ROLES.pattern + r"|对比|比较|怎么比|两[家方者个]|分别|关系|依赖|方向|先后|"
    r"\b(?:compare|comparison|versus|between|relationship|depends? on)\b", re.I)


def _subjects(text):
    # Three adjacent Han characters or a named word, not just a shared topic label.
    value = _RECALL_FILLER.sub(" ", _normalized(text))
    names = {t for t in _keywords(value) if len(t) >= 5 and not t.isdigit()}
    for run in _HAN.findall(value):
        names.update(run[i:i + 3] for i in range(len(run) - 2))
    return names


# Source order, not numbering, determines which visible user turns intervene.
_CONTINUATION = re.compile(
    r"^(?:(?:用户|我|曾|当时|另外|还|也|又|并且|再|同时|想|要求|补充|需要)[，,:： ]*)*"
    r"(?:还要|还需|还得|还应|也要|也需|还需要|还必须|还希望|补充|两[家方者]|这两|双方|"
    r"(?:统计|比较|对比)两[家方者]|(?:also|additionally|both)\b)", re.I)
_IDENTIFIER = re.compile(r"(?<![a-zA-Z0-9])[A-Z][A-Z0-9]{2,}(?![a-zA-Z0-9])|"
                         r"(?<![a-zA-Z0-9])[A-Za-z]+[-_]?[0-9]+(?![a-zA-Z0-9])")


def _identifiers(text):
    return {_normalized(m[0]) for m in _IDENTIFIER.finditer(text)}


def _neighbourhood(anchor, nearby):
    # At most two independent citations per seed. A message may have several
    # facts; all must be at the same observed time, branch and message.
    turns = {}
    if nearby:
        for (thread, branch, message), at in list(anchor.items())[:2]:
            rows = nearby(thread, branch, at)
            if not rows or rows[0] != (message, at):
                continue
            for distance, (other, observed) in enumerate(rows[1:4], 1):
                if 0 <= observed - at <= 60 * 60_000:
                    turns[thread, branch, other, observed] = distance
    return turns


def _comparison_target(text, terms, records, episodes, anchor, sources, nearby):
    """Only reopen a preceding turn that a dependent comparison can refer to."""
    if not nearby:
        return []
    if _CONTINUATION.match(text):
        # A short dependent clause can win on the topic alone. Recover only
        # the immediately preceding turn with a literal match in its body.
        shared = terms
    elif re.match(r"^(?:用户|曾|当时|我|想|要|再|还|希望)*(?:和|与|跟|拿|对比|比较)", text):
        shared = {t for t in terms & _keywords(_normalized(text)) if not _RELATION.search(t)}
    else:
        return []
    if not shared:
        return []
    options = [k for k in records if k in episodes and shared & _keywords(_normalized(records[k]))]
    if len(options) > 4:
        return []
    matches = []
    for key in options:
        before = sources(key)
        if before and before.keys().isdisjoint(anchor):
            window = _neighbourhood(before, nearby)
            if any(window.get((*ref, at)) == 1 for ref, at in anchor.items()):
                matches.append(key)
    return matches if len(matches) == 1 else []


def linked_history(query, docs, records, episodes, order, semantic, sources, *, nearby=None):
    """Promote independent interpretations and one-hop evidence, never a merged assertion."""
    if (not order or len(records) < 2 or not recalling(query) or _CURRENT_REFERENCE.search(query)
            or not _RELATION.search(query)):
        return []

    def score(k):
        return semantic.get(docs[k], 0)

    best = max(map(score, records), default=0)
    close = sorted((k for k in records if score(k) >= max(.42, best - .15)),
                   key=score, reverse=True)[:32]
    # Search the authorized bodies, never stable keys or generic topic headings.
    terms = _keywords(_RECALL_FILLER.sub(' ', _normalized(query)))
    named = _subjects(_RELATION.sub(" ", query)) | _identifiers(query)
    names = {k: _subjects(text) | _identifiers(text) for k, text in records.items()}
    # Only a leading literal match may veto an otherwise corroborated pair.
    direct = [k for k in order[:8] if k in records and names[k] & named]
    seeds = direct or [k for k in dict.fromkeys(close + order[:16]) if k in episodes
                       and terms & _keywords(_normalized(records[k]))]
    seeds = list(dict.fromkeys(seeds + [k for k in order[:8] if k in episodes
                                        and _CONTINUATION.match(records[k])]))[:8]
    if not seeds:
        return []
    shared = set().union(*(names[k] for k in seeds))
    supplements = [k for k, text in records.items() if k in episodes and _CONTINUATION.match(text)]
    candidates = [k for k in records if names[k] & shared]
    # Unindexed records can compete on explicit subject or discourse evidence.
    pool = list(dict.fromkeys(close + candidates[:16] + supplements[:16]))
    frequency = Counter(t for values in names.values() for t in values)
    promoted = []
    followups = set(supplements)
    for anchor in seeds:
        a = sources(anchor)
        if not a:
            continue
        if anchor in order and anchor in episodes:
            target = _comparison_target(records[anchor], terms, records, episodes, a, sources, nearby)
            if target:
                promoted.extend(target + [anchor])
        window = _neighbourhood(a, nearby) if anchor in order else {}
        identity = names[anchor] & named
        anchors = _identifiers(records[anchor])
        additions = {}
        for other in pool:
            if anchor == other or records[anchor] == records[other]:
                continue
            common = names[anchor] & names[other]
            historical = anchor in episodes and other in episodes
            follow = historical and other in followups and anchor in order
            if (not common and not follow) or (not historical and anchor not in direct):
                continue
            identifiers = _identifiers(records[other])
            b = sources(other)
            if not b:
                continue
            distance = min((window.get((*key, at), 99) for key, at in b.items()), default=99)
            # A pair below the lexical cut needs joint provenance, not merely
            # a high vector score or one generic word shared by both summaries.
            joint = a.keys() & b.keys() if historical and len(common) >= 2 else set()
            anchored = anchor in order and any(frequency[t] == 2 for t in common)
            if any(t == u and br == br2 and m != n and abs(a[t, br, m] - bt) <= 30 * 60_000
                   for t, br, m in joint for (u, br2, n), bt in (*a.items(), *b.items())):
                promoted.extend(sorted((anchor, other), key=score, reverse=True))
            elif identifiers - anchors:
                continue
            elif anchored and distance <= 3:
                promoted.extend((anchor, other))
            elif follow and distance <= 2:
                additions.setdefault(distance, []).append(other)
            elif (historical and len(identity) >= 2 and identity <= common
                  and (other in followups or len(anchors & identifiers) >= 2)
                  and any(t != u or br == br2 for t, br, _ in a for u, br2, _ in b)):
                # Long gaps and thread changes need explicit shared identity.
                promoted.extend((anchor, other))
        # Only a contiguous sequence of dependent clauses can supply omitted
        # subjects. Do not cross an independent turn or pick between siblings.
        for step in (1, 2):
            if len(additions.get(step, ())) != 1:
                break
            promoted.extend((anchor, additions[step][0]))
    return list(dict.fromkeys(promoted))[:4]


def _named_participants(text):
    return len(set(re.findall(r"(?<![A-Za-z0-9])[A-Z][A-Za-z0-9]+", text))) >= 2


# Names are evidence in the current visible bodies only. Never use a stale
# key, a hidden sibling, or another query to infer an identity.
_QUOTED_NAME = re.compile(r'[「“《"]([^」”》"。；\n]{2,40})[」”》"]')
_CODE = re.compile(r"(?<![a-z0-9_-])[a-z]+[-_]?[0-9]+[a-z]*(?![a-z0-9_-])", re.I)
_OWNER = re.compile(r"([\u3400-\u9fff]{2,12})的\s*([a-z]+[-_]?[0-9]+[a-z]*)(?![a-z0-9_-])", re.I)
_ALIAS = re.compile(
    r'(?:[「“《"]([^」”》"。；\n]{2,40})[」”》"]|(?<![a-z0-9_-])([a-z][a-z0-9_-]{1,39}))'
    r'(?:是(?:我的|我们的)?[\u3400-\u9fff]{1,10})?\s*(?:的|[,，(（])?\s*'
    r'(?:内部|平时)?(?:别名|简称|代号|又名|外号|昵称|也?叫作?|aka\b|also known as\b)(?:是|为|叫|[:：])?\s*'
    r'(?:[「“《"]([^」”》"。；\n]{2,40})[」”》"]|([a-z0-9_-]{2,32}|[\u3400-\u9fff]{2,8})(?=[，,。;；)）]|$))', re.I)


def _mentions(name, text):
    if name.isascii():
        return re.search(r"(?<![a-z0-9_-])" + re.escape(name) + r"(?![a-z0-9_-])", text) is not None
    return name in text


def _alias_context(query, records, facts, episodes, order, user_fact):
    """Join only a declared name and its direct attributes, within one visible space."""
    links = {}
    for key in facts:
        body = records[key]
        if not (m := _ALIAS.search(body)):
            continue
        name, alias = _normalized(m[1] or m[2]), _normalized(m[3] or m[4])
        if name != alias:
            links[key] = name, alias
    subjects = {name for name, alias in links.values() if _mentions(name, query) or _mentions(alias, query)}
    # Do not attribute a shared nickname to one project merely because the
    # question used its full title. Multiple owners need separate evidence.
    owners = {}
    for name, alias in links.values():
        owners.setdefault(alias, set()).add(name)
    links = {k: pair for k, pair in links.items() if pair[0] in subjects}
    if not links or len(links) > 8:
        return None
    # Never let a hypothesis or an assistant report establish an equivalence.
    valid = {k: pair for k, pair in links.items() if user_fact(k) and not re.search(
        r"不是|并非|未定|假如|如果|可能|曾经|打算|计划|[?？]|\b(if|not|was)\b", records[k], re.I)}
    if not valid or len({name for name, _ in valid.values()}) != 1:
        return [k for k in order if k in links]
    name = next(iter(valid.values()))[0]
    # A shared model is not a unique device. Resolve only with a distinguishing
    # qualifier in the question; ties expose the alternatives, never pick one.
    # A classifier attached to the common noun (one unit / that unit)
    # is not an instance qualifier. Split before extracting Han pairs.
    subject = re.sub(r"[那这一][台个套盏辆本只件座部张块款种]", " ", query.replace(name, " "))
    wanted = _keywords(_RECALL_FILLER.sub(" ", subject))
    hits = {k: wanted & _keywords(_normalized(records[k])) for k in valid}
    named = [k for k, (_, alias) in valid.items() if _mentions(alias, query)]
    winners = named or [k for k in valid if not any(hits[k] < terms for terms in hits.values())]
    single = len(set(valid.values())) == 1
    families = {}
    for k in winners:
        families.setdefault(valid[k], k)
    result = list(families.values())
    for _, alias in families:
        # If several devices share a model, only the instance name can tie
        # an attribute to one of them. Do not traverse another alias record.
        terms = wanted - _keywords(alias)
        details = {}
        for k, body in records.items():
            if k in links:
                continue
            text = _normalized(body)
            via_alias = len(owners[alias]) == 1 and _mentions(alias, text)
            if not via_alias and not (single and _mentions(name, text)):
                continue
            shared = terms & _keywords(text)
            if shared and not _ALIAS.search(body):
                # At equal literal support, an actual state or decision is
                # stronger than a past question, unless recalling the question.
                details[k] = (len(shared), k not in episodes or bool(re.search(r"假设|假如|问过|举例", query)))
        if details:
            best = max(details.values())
            result.extend([k for k in details if details[k] == best][:2])
    return list(dict.fromkeys(result))[:8]


def subject_context(query, docs, records, facts, episodes, order, semantic, user_fact):
    """Reduce competition between named instances, even within one conversation."""
    q = _normalized(query)
    if re.search(r"比较|对比|两[个种台套]|不同|\b(compare|both|versus)\b", q):
        return order
    if recalling(q) or (order and ("我" in q or _QUOTED_NAME.search(q))):
        aliases = _alias_context(q, records, facts, episodes, order, user_fact)
        if aliases is not None:
            return aliases
    if len(order) < 2:
        return order
    bodies = {k: _normalized(records[k]) for k in order if k in records}
    quoted = set(_QUOTED_NAME.findall(q))
    names = {k: set(_QUOTED_NAME.findall(t)) for k, t in bodies.items()}
    # A quoted selector is stronger than similarity between competing proposals.
    if len(quoted) == 1 and any(quoted & v for v in names.values()):
        order = [k for k in order if not names.get(k) or quoted & names[k]]
    owners = {k: _OWNER.findall(t) for k, t in bodies.items()}
    selected = {(label, model) for key in order for label, model in owners.get(key, ())
                if label in q and _mentions(model, q)}
    if len(selected) == 1:
        label, model = selected.pop()
        order = [k for k in order if not any(other == model and name != label
                 for name, other in owners.get(k, ()))]
    if recalling(q) and not _CODE.search(q) and semantic:
        # Weak lexical matches on an attribute alone cannot pick a device
        # among unrelated numbered models when no alias is available.
        numbered = {k: _CODE.findall(bodies[k]) for k in order if k in bodies}
        if len({code for codes in numbered.values() for code in codes}) > 1:
            order = [k for k in order if not numbered.get(k) or semantic.get(docs[k], 1) >= .40]
    return order


def independent_sources(query, order, sources):
    """Local labels distinguish separate histories without exporting identifiers."""
    if not recalling(query) or not _ROLES.search(query):
        return {}
    groups, result = {}, {}
    for k in order:
        origins = {(t, b) for t, b, _ in sources(k)}
        if len(origins) == 1:
            result[k] = groups.setdefault(origins.pop(), len(groups) + 1)
    return result if len(groups) > 1 else {}


def _distinct_evidence(query, records, base, sources):
    """Suppress a generic echo only when a different thread has stronger support."""
    if (len(base) < 2 or not recalling(query) or _ROLES.search(query)
            or re.search(r"对比|比较|两[种个家套]|不同|\b(compare|both|versus)\b", query, re.I)):
        return base
    # A generic paraphrase can outrank the specific record. Compare the bodies
    # of all original seeds, without topic labels or newly expanded records.
    wanted = _keywords(_RECALL_FILLER.sub(" ", _normalized(query)))
    hits = {k: wanted & _keywords(_normalized(records[k])) for k in base if k in records}
    strong = [k for k, terms in hits.items() if len(terms) >= 2 and sources(k)]
    if not strong:
        return base
    threads = {t for k in strong for t, _, _ in sources(k)}
    keep = []
    for key in base:
        terms = hits.get(key)
        if terms is not None and len(terms) <= 1 and any(terms <= hits[k] for k in strong):
            other = sources(key)
            if other and all(t not in threads for t, _, _ in other):
                continue
        keep.append(key)
    return keep


def expand_context(query, docs, records, episodes, facts, order, semantic, sources, *, nearby=None):
    """Adjudicate all additions from original seeds before the eight-item cut."""
    if not order:
        return []
    cache = {}

    def links(key):
        if key not in cache:
            cache[key] = sources(key) or {}
        return cache[key]

    base = order[:8]
    same = _same_turn(query, docs, base, semantic, episodes, facts, links)
    related = linked_history(query, docs, records, episodes, order, semantic, links, nearby=nearby)
    base = _distinct_evidence(query, records, base, links)
    if related:
        # An expansion is extra evidence. Do not evict an already ranked
        # companion fact from the very observation being expanded.
        direct = set(rank(query, docs, mode="lexical", selective=True))
        anchors = {ref for k in related if k in base for ref in links(k)}
        base = [k for k in base if k in direct or not anchors.isdisjoint(links(k))]
    if episodes and recalling(query) and not _CURRENT_REFERENCE.search(query) and _ROLES.search(query):
        ids = _identifiers(query)
        rivals = [k for k in order[:32] if k in episodes]
        named = [k for k in rivals if ids and ids <= _identifiers(records[k])]
        if named:
            # Explicit actors disambiguate similar proposals. Keep corroborating
            # material only if attached to a named proposal.
            related = related if set(named).intersection(related) else []
            base = named + [k for k in base if k not in episodes]
        elif rivals and not ids:
            first = rivals[0]
            threads = {t for t, _, _ in links(first)}
            score = semantic.get(docs[first], 0)
            # Semantic recall may have lost a rival at the normalized score floor.
            # Do not introduce one on the strength of a named subject alone.
            topic = docs[first].removesuffix(records[first]).strip()
            if (not semantic and _ROLES.search(topic) and _named_participants(records[first])
                    and len(_keywords(_normalized(topic)) & _keywords(_normalized(query))) >= 2):
                # A role-specific heading plus multiple named actors provides
                # independent support for an alternative, not a join key.
                alternatives = [k for k in records if k in episodes and k not in order
                                and docs[k].removesuffix(records[k]).strip() == topic
                                and _named_participants(records[k])]
                if len(alternatives) == 1:
                    rivals += alternatives
            elif score >= .58 and len(_subjects(query) & _subjects(records[first])) < 2:
                close = [k for k in records if k in episodes and k not in order
                         and semantic.get(docs[k], 0) >= max(.50, score - .12)]
                rivals += sorted(close, key=lambda k: semantic[docs[k]], reverse=True)[:2]
            for other in rivals[1:]:
                if threads and any(t not in threads for t, _, _ in links(other)):
                    base = [first, other] + base
                    break
    # No promoted record is itself a seed. Preserve the original same-turn anchor.
    return list(dict.fromkeys(related + base[:1] + same + base[1:]))[:8]


def _same_turn(query, docs, order, semantic, episodes, facts, sources):
    """Recover one separately asked facet from the same active source, never its raw turn."""
    if not semantic:
        return []
    parts = [s.strip() for s in re.split(r"[?？]", query) if s.strip()]
    # A generic first clause can win lexical rank ahead of the actual subject.
    # Only use a strong anchor that was already selected, never a rejected row.
    primary = max(order, key=lambda k: semantic.get(docs[k], 0))
    strength = semantic.get(docs[primary], 0)
    terms = personal_subject(query, docs[primary]) if primary in facts and strength >= .50 else set()
    if not terms and (strength < .65 or (len(parts) < 2 and not episodes)):
        return []

    anchor = sources(primary).keys()
    if not anchor:
        return []
    if terms:
        # A compact profile and the way the person works can be separate facts.
        # Require a single corroborating fact, not every item from that turn.
        candidates = [k for k in facts if k not in order and same_subject(terms, docs[k])]
        if len(candidates) > 32:
            return []  # Cannot establish uniqueness in the lookup budget.
        related = [k for k in candidates if anchor & sources(k).keys()]
        if len(related) == 1:
            return related
    if strength < .65:
        return []
    for part in parts[1:3]:
        # Rank only the pre-filtered, authorized view. Do not use the title,
        # widen scope, re-open pending work, or embed a second query.
        hit = rank(part, docs, mode="lexical", selective=True)[:1]
        if not hit or hit[0] in order or semantic.get(docs[hit[0]], 0) < .50:
            continue
        if anchor & sources(hit[0]).keys():
            return hit
    # A single retrospective question can span a project description and
    # a distinct episode from the same turn. Do not expand on identity alone.
    if episodes:
        candidates = {k: docs[k] for k in episodes if k not in order and semantic.get(docs[k], 0) >= .68}
        detail = missing_detail(query, docs[primary], candidates, semantic)
        if detail and anchor & sources(detail).keys():
            return [detail]
    return []


def missing_detail(query, anchor, candidates, semantic):
    """One strong historical match must add independent terms, not echo the topic."""
    if not recalling(query) or _CURRENT_REFERENCE.search(query):
        return None
    remaining = _keywords(_RECALL_FILLER.sub(" ", _normalized(query))) - _keywords(_normalized(anchor))
    if len(remaining) < 2:
        return None
    minimum = max(.68, semantic[anchor] - .12)
    matches = {key: semantic.get(text, 0) for key, text in candidates.items()
               if semantic.get(text, 0) >= minimum and len(remaining & _keywords(_normalized(text))) >= 2}
    return max(matches, key=matches.get, default=None)


def episode_anchor(query, key, text):
    """During local-only recall, a title can corroborate but not replace body evidence."""
    shared = _keywords(_RECALL_FILLER.sub(" ", _normalized(query))) & _keywords(_normalized(key))
    return len(shared) >= 2 and bool(shared & _keywords(_normalized(text)))


def relevant_open(query, topic, similarity):
    """An old question is weak evidence for a new task, not a standing preference."""
    if (similarity is not None and similarity >= 0.58) or recalling(query) or _FOLLOW_UP.search(query):
        return True
    return bool(_keywords(_normalized(query)) & _keywords(_normalized(topic)))


# Relocation often shares no words with the old address. Match the user’s
# residence, not a destination, a relative’s address or an office relocation.
_MOVE = re.compile(r"^(?:更正[,: ]*|纠正[,: ]*)?我(?:已经|现在|最近|刚刚|刚|已)?(?:搬家到|搬到了?|迁居到|改住|现住|现在住在)|"
                   r"^(?:correction[:, ]+)?i (?:have |just )?(?:moved to|now live in)\b", re.I)
_HOME = re.compile(r"^(?:用户|本人|我)?(?:目前|现在|现|长期)?(?:居住在|居住地|住在|住址|常住地|家庭地址|家住|定居)|"
                   r"^(?:the user |i )?(?:lives? in|home address|resides? in)\b", re.I)
_HOME_NAMES = {"住所", "住址", "居住地", "家庭地址", "常住地", "home address", "residence"}
_FORGET = re.compile(r"^(?:麻烦|请|帮我|请你|你)?(?:忘记|忘掉|删除|清除|别再记|不要再记)(?:关于)?(?:我的|我)?|"
                     r"^(?:please )?(?:forget|erase|delete) (?:my )?", re.I)
_CORRECTION = re.compile(r"更正|纠正|不再|改为|改成|换成|换了|搬到|不对[，,。]|不是(?=.{1,50}而是)|而是|"
                         r"\b(?:correction|no longer|instead of|changed? (?:to|from)|switched to)\b", re.I)


def correction_terms(text):
    # Only suppress stale evidence; unreviewed pending messages never become recall text.
    if not text or len(text) > 800 or text.rstrip().endswith(("?", "？")):
        return set()
    text = _normalized(text).strip()
    if _MOVE.match(text) and not re.search(r"如果|假设|怎么办|会怎样|\bif\b", text):
        return {"field:residence"}
    if _FORGET.match(text):
        target = _FORGET.sub("", text).strip(" 。！!.")
        if len(target) >= 2:
            return {"forget:" + target} | ({"field:residence"} if target in _HOME_NAMES else set())
    if not _CORRECTION.search(text):
        return set()
    return _keywords(_CORRECTION.sub(" ", text))


def correction_masks(text):
    """A complete assertion may precede a question; do not mix their subjects."""
    if not text or len(text) > 800:
        return []
    masks = []
    for clause in re.split(r"[。！!；;\n]|\.(?=\s)|(?<=[?？])", text):
        if re.search(r"如果|假如|假设|要是|万一|\b(?:what if|if|suppose)\b", clause, re.I):
            continue
        if terms := correction_terms(clause):
            masks.append(terms)
    return masks


def superseded(row, corrections):
    if not corrections:
        return False
    content = _normalized(document(row))
    terms = _keywords(content)
    for at, updated in corrections:
        if at <= row["at"]:
            continue
        if "field:residence" in updated and (_HOME.search(_normalized(row["text"])) or
                                               _normalized(row["key"]) in _HOME_NAMES):
            return True
        if any(t.startswith("forget:") and t[7:] in content + " " + _normalized(row["key"]) for t in updated):
            return True
        shared = terms & updated
        if len(shared) >= 2 or any(len(t) >= 4 for t in shared):
            return True
    return False


def personal_context(query, docs, records, order, semantic):
    """Return at most one extra, already visible durable fact or preference."""
    if not records or not semantic or len(order) >= 8:
        return []
    q = _normalized(query).strip()
    # A choice about personal fit is not necessarily a request for live data.
    q = re.sub(r"^我(?:现在|目前)(?=适合|该不该|要不要)", "我", q)
    if (len(q) > 160 or recalling(q) or _TAILORED.search(q) or _ONLY.search(q)
            or _CORRECTION.search(q) or _FORGET.match(q) or _FOLLOW_UP.search(q)):
        return []
    # A request for information or a bare plan is not a personal choice.
    choice = r"(?:怎么|如何)(?:选|挑|权衡|取舍)|哪[个种款].{0,12}(?:合适|更好)|合适吗|可行吗|有(?:什么|哪些)(?:限制|约束)"
    plan = r"我(?:想|准备|考虑|打算|计划|只能|需要|平时|每天)|对我(?:而言|来说)"
    if not re.search(
            r"(?:适合|适用于)我(?:自己|本人)?(?:[吗呢么的嘛啊?,。! ]|$)|"
            r"我(?:更|比较)?(?:适合|该不该|要不要|能不能|能否|是否适合)|"
            r"我(?:应该|该|能)(?:选|挑|[^。!?]{0,40}(?:吗|哪|还是))|"
            rf"(?:我(?:应该|该)?|(?:{plan})[^。!?]{{1,64}})(?:{choice})|"
            r"\b(?:(?:which .{1,32} |^|[,;] )should i|should i (?:choose|pick)|"
            r"would .{1,48} (?:work for|suit|fit) me|(?:suitable|right|better) for me)\b", q):
        return []
    if re.search(r"了解|知道|解释|介绍|科普|理解|忽略|(?:不|不要|别)(?:考虑|参考|结合)|(?:给|替|帮)(?!我|自己)|"
                 r"\b(?:explain|describe|understand|ignore|in general|for someone else)\b", q):
        return []
    transient = (r"最新|实时|今天|明天|本周|这周|本月|临时|暂时|近期|最近|当前|目前|现在|"
                 r"\b(?:latest|today|currently|temporary|this week)\b")
    visible = set(docs.values())
    if re.search(transient, q) or not visible or not visible <= semantic.keys():
        return []
    # Compare only the visible documents, not scores from other scopes.
    leader = max(visible, key=semantic.get)
    peak = semantic[leader]
    isolated = (not order and len(visible) >= 4 and peak >= .62
                and peak - max(semantic[s] for s in visible if s != leader) >= .12)
    subject = re.sub(rf"{plan}|我|适合|应该|该|还是|选择?|要不要|哪[个种款]|限制|约束|"
                     r"\b(?:choose|suit|fit|work|better|right|suitable)\b", " ", q)
    wanted = {t for t in _keywords(subject) if t.isalpha() and (len(t) >= 4 or _HAN.fullmatch(t))}
    if not wanted:
        return []
    matches = {}
    for key, body in records.items():
        if key not in docs:
            continue
        score = semantic[docs[key]]
        if score < max(.50, peak - .05):
            continue
        text = _normalized(body)
        if re.search(transient, text) or recalling(text):
            continue
        shared = wanted & _keywords(text)
        if shared and (score >= .56 or len(shared) >= 2 or any(len(t) >= 5 for t in shared)):
            matches[key] = score
        # Without a shared subject, rescue only an isolated practical match
        # missed by rank, never a second choice or a topic-only echo.
        elif (isolated and docs[key] == leader
              and not wanted.intersection(_keywords(_normalized(docs[key])))
              and re.search(r"^(?:用户|本人|我)|每天|日常|平时|长期|习惯|偏好|优先|通常|经常|喜欢|"
                            r"\b(?:i|my|the user|usually|always|prefers?)\b", text)):
            matches[key] = score
    if not matches:
        return []
    first = max(matches, key=matches.get)
    if first in order or any(matches[first] - score < .04 for k, score in matches.items() if k != first):
        return []
    return [first]
