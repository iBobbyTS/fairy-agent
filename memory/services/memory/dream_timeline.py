"""Pure reduction of confirmed Code results to one expiring project timeline."""
from calendar import monthrange
from datetime import date, timedelta
import json
import re
from typing import NamedTuple


SYSTEM = """
另在顶层输出 events 数组（最多32项，存疑或无结果给 []），例如：
"events":[{"ref":"1","quote":"已新增批量导出。","kind":"feature","aspect":"GUI","title":"批量导出"}]。
每项仅以上五个字符串。只记本项目正式 assistant 明确报告已做完的粗粒度成果；quote 逐字复制该 ref 的 assistant 连续原文（单句，至多200字，含明确完成标志如“已新增”“修复了”或英文过去式）；不要需求、计划、假设、未证实的结果或引用他人。
title 从 quote 连续摘取 2–32 字的功能或问题名（仅汉字、英文字母、数字、词间空格）；不含动作、路径、标识符、命令或实现细节。
kind：feature 新增功能；change 其他已完成改动；fix 修复既有问题或来源不明的错误；仅当 quote 明说由新增功能新引入时用 regression，title 必须是该功能原名。
aspect 选 GUI、运行时错误处理、性能、数据、集成、工程、其他之一；同一事项只记一次，不要自行推算时间或合并不同功能。"""

_ASPECTS = {"GUI", "运行时错误处理", "性能", "数据", "集成", "工程", "其他"}
_ACTIONS = {"feature": "新增", "change": "调整", "fix": "修复"}


def _verbs(chinese, english):
    # Require a completion marker, not a bare task label from a checklist.
    return re.compile(rf"已(?:经)?(?:{chinese})|(?:{chinese})了|\b(?:{english})\b", re.I)


_FIX = _verbs("修复|修正|解决|修好", "fixed|resolved|corrected")
_RESULT = {
    "feature": _verbs("新增|添加|支持|上线|实现|推出|完成", "added|introduced|implemented|completed"),
    "change": _verbs("更新|优化|调整|改进|改为|完成|改造|重构|移除|删除", "updated|improved|changed|removed|completed"),
    "fix": _FIX,
    "regression": _FIX,
}
_UNCERTAIN = re.compile(
    r"[?？]|未(?!读)|没|并非|无法|不能|不确定|可能|预计|如果|假设|计划|待办|准备|打算|建议|将要|将会|即将|将(?:新增|修复|完成)|"
    r"请(?!求)|需要|希望|是否|示例|例如|引用|用户(?:说|要求|请求)|下一步|后续|正在|尝试|尚在|声称|撤销|回滚|"
    r"\b(?:if|not|never|might|will|would|should|could|may|plan|please|example|failed|pending|trying)\b|n[’']t\b", re.I)
_DETAIL = re.compile(r"函数|方法名|类名|变量|字段|参数|源码|代码行|堆栈|脚本|正则表达式|数据库表|命令行参数|"
                     r"\b(?:def|class|function|const|import|select|update|return)\b|[0-9a-f]{7,}", re.I)
_MAX_ROWS = 64
_MAX_STATE = 6800


def reports_repair(text):
    """Do not persist a repair log in a non-expiring Code article."""
    return bool(_FIX.search(text))


class _Entry(NamedTuple):
    day: date
    at: int
    kind: str
    aspect: str
    title: str


def _entry(day, at, kind, aspect, title):
    if (not isinstance(day, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day)
            or type(at) is not int or not 0 <= at < 10**15
            or not isinstance(kind, str) or kind not in _RESULT
            or not isinstance(aspect, str) or aspect not in _ASPECTS
            or not isinstance(title, str) or not 2 <= len(title) <= 32
            or not re.fullmatch(r"[a-zA-Z0-9一-鿿]+(?: [a-zA-Z0-9一-鿿]+)*", title)
            or not re.search(r"[a-zA-Z一-鿿]", title) or _DETAIL.search(title)):
        raise ValueError("invalid timeline entry")
    return _Entry(date.fromisoformat(day), at, kind, aspect, title)


def _confirmed(event, refs):
    if (not isinstance(event, dict) or event.keys() != {"ref", "quote", "kind", "aspect", "title"}
            or not all(isinstance(v, str) and v.strip() for v in event.values())):
        raise ValueError("invalid timeline event")
    source = refs.get(event["ref"])
    if not isinstance(source, dict) or not isinstance(source.get("assistant"), str):
        raise ValueError("missing timeline source")
    entry = _entry(source.get("localDate"), source.get("at"), event["kind"], event["aspect"], event["title"])
    quote, answer = event["quote"], source["assistant"]
    # Inspect the enclosing sentence: a model may have omitted a leading negation.
    if (len(quote) > 200 or entry.title not in quote or quote not in answer
            or not _RESULT[entry.kind].search(quote)
            or not any(quote.strip(" 。！!；;\n.") in sentence and not _UNCERTAIN.search(sentence)
                       and "失败" not in sentence.replace(entry.title, "")
                       for sentence in re.split(r"[。！!；;\n]|\.(?=\s|$)", answer))):
        raise ValueError("unsupported timeline result")
    if entry.kind == "regression":
        name = re.escape(entry.title)
        if not re.search(rf"{name}(?:功能)?新引入|(?:新增|本次).{{0,8}}{name}.{{0,8}}(?:引发|引入|导致|造成)|"
                         rf"\bintroduced by (?:the )?{name}\b", quote, re.I):
            raise ValueError("unsupported timeline regression")
    return entry


WEEKLY = """本次还需做固定自然周归纳。仅对 weeksToSummarize 指定的周额外返回 weeklySummaries 对象，
键为该周 start 原样日期，值为一段对外可读的中文进展（目标60–100字，最多120字，无换行、不写日期）。
综合该周 days、recent 中 recentDates 指定的明细以及该周 refs 对应的本次有效 events，按功能方向合并，
不要逐日罗列、复制原文或跨周引用。修复只写方面；新功能引入的修复并入功能。禁止路径、文件名、代码、授权、具体故障或无依据的发布结论。
该周没有任何已确认成果则省略该键。无 changes 时 items、events、ignored 均为空数组。
例如："weeklySummaries":{"2026-12-21":"完善选片工具的批量导出与筛选能力，改善界面稳定性。"}。"""


def _monday(day):
    return day - timedelta(days=day.weekday())


def _cutoff(today):
    year, month = (today.year, today.month - 1) if today.month > 1 else (today.year - 1, 12)
    return date(year, month, min(today.day, monthrange(year, month)[1]))


def _load(previous):
    if previous == "":
        return [], {}
    if not isinstance(previous, str) or len(previous) > _MAX_STATE:
        raise ValueError("invalid timeline state")
    try:
        data = json.loads(previous)
    except RecursionError as exc:
        raise ValueError("invalid timeline state") from exc
    if not isinstance(data, dict) or data.keys() != {"days", "weeks"}:
        raise ValueError("invalid timeline state")
    rows, weeks = data["days"], data["weeks"]
    if (not isinstance(rows, list) or len(rows) > _MAX_ROWS
            or any(not isinstance(row, list) or len(row) != 5 for row in rows)):
        raise ValueError("invalid timeline state")
    entries = [_entry(*row) for row in rows]
    if any(row.kind == "regression" or row.kind == "fix" and row.title != "问题" for row in entries):
        raise ValueError("unexpected timeline repair details")
    _check_weeks(weeks)
    return entries, weeks


def _check_weeks(weeks):
    if not isinstance(weeks, dict) or len(weeks) > 5:
        raise ValueError("invalid weeks")
    for start, text in weeks.items():
        if (not isinstance(start, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", start)
                or date.fromisoformat(start).weekday() != 0 or not isinstance(text, str)
                or not text.strip() or len(text) > 120 or not text.isprintable() or _DETAIL.search(text)):
            raise ValueError("invalid weekly summary")


def _daily(entries, today, weeks, *, final=True):
    # Group daily work, but never synthesize a week by dropping older entries.
    cutoff = _cutoff(today)
    active = sorted({row for row in entries if cutoff <= row.day <= today}, reverse=True)
    features = [row for row in active if row.kind == "feature"]
    grouped = {}
    for row in active:
        if row.kind == "regression" and any(f.title == row.title and 0 <= row.at - f.at <= 72 * 3_600_000
                                            for f in features):
            continue
        if row.kind in {"regression", "fix"}:
            row = row._replace(kind="fix", title="问题")
        # Keep the last three closed calendar days even after sealing their week.
        # Non-final writes keep one extra day internally so the last batch still
        # has the same 72-hour comparison window. It is never shown on read.
        if (today - row.day).days > (3 if final else 4) and _monday(row.day).isoformat() in weeks:
            continue
        group = grouped.setdefault((row.day, row.aspect), {})
        if len(group) < 5:
            group.setdefault((row.kind, row.title), row)
    # A busy day cannot evict all the work from another recent date or week.
    by_day = {}
    for (day, _), group in grouped.items():
        by_day.setdefault(day, []).extend(group.values())
    kept = []
    for rank in range(max(map(len, by_day.values()), default=0)):
        kept.extend(rows[rank] for rows in by_day.values() if rank < len(rows))
        if len(kept) >= _MAX_ROWS:
            break
    return sorted(kept[:_MAX_ROWS], reverse=True)


def _days(entries):
    by_day = {}
    for row in entries:
        aspects = by_day.setdefault(row.day, {})
        aspects.setdefault(row.aspect, []).append(_ACTIONS[row.kind] + row.title)
    days = {}
    for day, groups in by_day.items():
        # Reserve room for each recent date, including on very active projects.
        highlights = []
        for aspect, items in groups.items():
            for i, item in enumerate(items):
                part = (aspect + "：" if i == 0 else "") + item
                if len("；".join(highlights + [part])) > 200:
                    break
                highlights.append(part)
        days[day] = "；".join(highlights)
    return days


def _active(previous, today):
    entries, weeks = _load(previous)
    # Weekly prose is indivisible. Expire it once its Sunday leaves the calendar month.
    cutoff = _cutoff(today)
    weeks = {k: v for k, v in weeks.items() if date.fromisoformat(k) + timedelta(days=6) >= cutoff}
    return _daily(entries, today, weeks), weeks


def context(previous, changes, today, *, final):
    """No sealed prose in prompts. Share recent daily details with week input by date."""
    # The batch being organized is in changes, so include the three preceding days.
    yesterday = today - timedelta(days=1)
    end = yesterday if changes and changes[-1]["at"].startswith(yesterday.isoformat()) else today
    entries, weeks = _active(previous, end)
    days = _days(entries)
    recent, requests = [], {}

    def request(day):
        start = _monday(day)
        key = start.isoformat()
        if not final or start >= _monday(today) or key in weeks or day < _cutoff(today):
            return None
        return requests.setdefault(key, dict(start=key, end=(start + timedelta(days=6)).isoformat(),
                                             days={}, recentDates=[], refs=[]))

    for day, text in days.items():
        week = request(day)
        if end - timedelta(days=3) <= day < end:
            recent.append(f"{day} · {text}")
            if week:
                week["recentDates"].append(day.isoformat())
        elif week:
            week["days"][day.isoformat()] = text
    for row in changes:
        if week := request(date.fromisoformat(row["at"][:10])):
            week["refs"].append(row["ref"])
    fields = {"recent": "\n".join(recent)} if recent else {}
    if requests:
        fields["weeksToSummarize"] = [requests[k] for k in sorted(requests)]
    return fields


def merge(previous: str, events: list, refs: dict[str, dict], today: date, *, summaries=None, final=True) -> str:
    """Seal only completed weeks. No old prose, quotes or references in the next request."""
    if not isinstance(events, list) or len(events) > 32 or not isinstance(refs, dict):
        raise ValueError("invalid timeline batch")
    entries, weeks = _load(previous)
    entries.extend(_confirmed(event, refs) for event in events)
    cutoff = _cutoff(today)
    weeks = {k: v for k, v in weeks.items() if date.fromisoformat(k) + timedelta(days=6) >= cutoff}
    rows = _daily(entries, today, weeks, final=final)
    if summaries is not None:
        _check_weeks(summaries)
        due = {_monday(row.day).isoformat() for row in rows if row.day < _monday(today)} - weeks.keys()
        if due != summaries.keys():
            raise ValueError("weekly summaries must match exactly the completed active weeks")
        weeks.update(summaries)
        rows = _daily(rows, today, weeks)
    if not rows and not weeks:
        return ""
    state = json.dumps(dict(days=rows, weeks=weeks), ensure_ascii=False, separators=(",", ":"), default=date.isoformat)
    if len(state) > _MAX_STATE:
        raise ValueError("timeline exceeds state budget")
    return state


def render(previous: str, today: date) -> str:
    entries, weeks = _active(previous, today)
    lines = []
    for day, body in _days(entries).items():
        lines.append(f"{day} · {body}")
    for start in sorted(weeks, reverse=True):
        end = date.fromisoformat(start) + timedelta(days=6)
        lines.append(f"{start} 至 {end} · {weeks[start]}")
    kept = []
    size = 0
    for line in lines:
        if size + len(line) + 1 <= 1200:
            kept.append(line)
            size += len(line) + 1
    return "\n".join(kept)
