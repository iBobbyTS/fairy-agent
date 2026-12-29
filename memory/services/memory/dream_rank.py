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
    """Pin main, then prioritize relevant titles and bodies without copying or trimming rows."""
    query = _normalized(query or "")
    wanted = set() if _TRANSLATE.match(query) else terms(query)
    ranked = []
    for row in rows:
        main = row["title"] == "main"
        title_hits = hits = 0
        if wanted:
            title = wanted & terms(row["title"])
            title_hits = len(title)
            hits = len(title | (wanted & terms(row["content"])))
        if local or main or hits:
            priority = main, hits, title_hits, row["at"]
            ranked.append((priority, row))
    ranked.sort(key=lambda item: item[0], reverse=True)
    return [row for _, row in ranked]
