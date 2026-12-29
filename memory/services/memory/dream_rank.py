"""Choose whole notebook entries from an already visible space."""

import re
from unicodedata import normalize


def _normalized(text):
    return normalize("NFKC", text).casefold().strip()


_HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\U00020000-\U000323af]+")
_WORDS = re.compile(r"[^\W_]+")
_STOP = set("""a an and are as at be by can could do does for from have how i in is it me my of on
    or our please should that the this to was we what when where which who why will with would you your
    did previously remember prefer like""".split())
_FILLER = re.compile("什么|怎么|如何|哪些|哪个|是否|可以|需要|现在|之前|这个|那个|我的|我们|你们|用户|"
                     "请问|一下|喜欢|偏好|帮我|能否|上次|当时|提过|说过|还记得|有没有|还有|一个|一台")


def _keywords(text):
    # Keep Latin words intact and never form Han pairs across punctuation.
    terms = set(_WORDS.findall(_HAN.sub(" ", text))) - _STOP
    for run in _HAN.findall(_FILLER.sub(" ", text)):
        terms.update(run[i:i + 2] for i in range(len(run) - 1))
    return terms


_SYNONYMS = {word: group[0] for group in (
    ("登录", "登入", "login"), ("延迟", "延时", "时延", "latency"),
    ("回滚", "回退", "rollback", "revert"), ("发布", "上线", "发版", "release"),
    ("酒店", "住宿", "宾馆", "旅馆", "hotel", "hotels"), ("出行", "旅行", "旅游", "travel", "trip"),
    ("航班", "机票", "flight", "flights"), ("简洁", "简短", "精简", "brief", "concise"),
) for word in group}


def terms(text):
    words = _keywords(_normalized(text).replace("响应时间", "延迟"))
    return {_SYNONYMS.get(word, word) for word in words if not word.isdigit()}


_TRANSLATE = re.compile(
    r"^(?:请|帮我|请帮我)?(?:直接|只需|只)?(?:翻译(?!偏好|习惯)|译成|(?:把|将).+?(?:翻译|译成))"
    r"|^(?:please )?(?:just )?translate\b", re.S)


def choose(rows, query, *, local=False):
    """Pin core, then prioritize relevant titles and bodies without copying or trimming rows."""
    query = _normalized(query or "")
    wanted = set() if _TRANSLATE.match(query) else terms(query)
    ranked = []
    for row in rows:
        core = row["kind"] == "core"
        title_hits = hits = 0
        if wanted:
            title = wanted & terms(row["title"])
            title_hits = len(title)
            hits = len(title | (wanted & terms(row["content"])))
        if local or core or hits:
            priority = core, hits, title_hits, row["at"]
            ranked.append((priority, row))
    ranked.sort(key=lambda item: item[0], reverse=True)
    return [row for _, row in ranked]


# Relocation often shares no words with the old address. Match the user’s
# residence, not a destination, a relative’s address or an office relocation.
_MOVE = re.compile(r"^(?:更正[,: ]*|纠正[,: ]*)?我(?:已经|现在|最近|刚刚|刚|已)?(?:搬家到|搬到了?|迁居到|改住|现住|现在住在)|"
                   r"^(?:correction[:, ]+)?i (?:have |just )?(?:moved to|now live in)\b", re.I)
_HOME = re.compile(r"(?:^|[。;\n])\s*(?:用户|本人|我)?(?:目前|现在|现|长期)?(?:居住在|居住地|住在|住址|常住地|家庭地址|家住|定居)|"
                   r"(?:^|[.;\n])\s*(?:the user |i )?(?:lives? in|home address|resides? in)\b", re.I)
_HOME_NAMES = {"住所", "住址", "居住地", "家庭地址", "常住地", "home address", "residence"}
_FORGET = re.compile(r"^(?:麻烦|请|帮我|请你|你)?(?:忘记|忘掉|删除|清除|别再记|不要再记)(?:关于)?(?:我的|我)?|"
                     r"^(?:please )?(?:forget|erase|delete) (?:my )?", re.I)
_CORRECTION = re.compile(r"更正|纠正|不再|改为|改成|换到|改回|换成|换了|搬到|不对[，,。]|不是(?=.{1,50}而是)|而是|"
                         r"\b(?:correction|no longer|instead of|changed? (?:to|from)|switched to)\b", re.I)
_CHANGE = re.compile(r"^(?:更正[,: ]*|纠正[,: ]*)?(?:我的)?([^,。?]{2,40}?)(?:改为|改成|换到|改回|换成)")


def _correction_terms(text):
    if text.endswith("?") or re.search(r"如果|假如|假设|要是|万一|怎么办|会怎样|\b(?:if|suppose)\b", text):
        return set()
    if _MOVE.match(text):
        return {"field:residence"}
    if _FORGET.match(text):
        target = _FORGET.sub("", text).strip(" .")
        if target in _HOME_NAMES:
            return {"field:residence"}
        return {"forget:" + target} if len(target) >= 2 else set()
    # An explicit subject may be only two characters. Do not match the replacement value.
    if (change := _CHANGE.match(text)) and len(subject := change[1].strip()) >= 2:
        return {"subject:" + subject} | _keywords(subject)
    if _CORRECTION.search(text):
        return _keywords(_CORRECTION.sub(" ", text))
    return set()


def correction_masks(text):
    """A complete assertion may precede a question; do not mix their subjects."""
    if not text or len(text) > 800:
        return []
    text = _normalized(text)
    if _TRANSLATE.match(text):
        return []
    masks = []
    for clause in re.split(r"[。!;\n]|\.(?=\s)|(?<=\?)", text):
        if terms := _correction_terms(clause.strip()):
            masks.append(terms)
    return masks


def superseded(row, corrections):
    """Only suppress stale entries; the pending correction is never returned as evidence."""
    if not corrections:
        return False
    title, body = _normalized(row["title"]), _normalized(row["content"])
    content = title + " " + body
    terms = _keywords(content)
    for at, updated in corrections:
        if at <= row["at"]:
            continue
        if "field:residence" in updated and (_HOME.search(body) or title in _HOME_NAMES):
            return True
        for term in updated:
            if term.startswith(("forget:", "subject:")):
                target = term.split(":", 1)[1]
                if target.isascii():
                    if re.search(r"(?<![a-z0-9])" + re.escape(target) + r"(?![a-z0-9])", content):
                        return True
                elif target in content:
                    return True
        shared = terms & updated
        if len(shared) >= 2 or any(len(t) >= 4 for t in shared):
            return True
    return False
