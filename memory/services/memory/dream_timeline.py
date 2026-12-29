"""Reduce classified Code events to one expiring project timeline."""
from calendar import monthrange
from datetime import date, datetime, timedelta
import json
from typing import NamedTuple

from dream_topics import validate_body


SYSTEM = """
顶层必须输出 events 数组。只记录本项目已完成的粗粒度成果，不记需求、计划、假设和待办；无成果给 []。
每项为 [时间,类别,方面,标题]，例如 "events":[["14:30","feature","GUI","批量导出"]]。
沿用对话行时间：有 date 时为 HH:MM，否则为 YYYY-MM-DD HH:MM。
类别：feature 新增功能；change 其他改动；fix 修复既有或原因不明的问题；regression 修复新增功能引入的问题，标题用该功能原名，72 小时内自动归并。
方面选 GUI、运行时错误处理、性能、数据、集成、工程、其他之一。标题为 2–32 字的功能或问题名，不含动作、路径、文件名、秘密或实现细节。
同一事项只记一次；recent 为此前近期成果，仅供识别同名功能和周结，不重复记录。"""

WEEKLY = """
本次还需返回 weeklySummaries 对象，仅以 weeksToSummarize 指定的自然周 start 原样日期为键。
按每周起止日期，综合 days、recent 中 recentDates 指定的明细及本次 events，按功能方向合并成一段对外可读的中文进展。
每段目标 60–100 字，最多 120 字，无换行，不写日期，不逐日罗列。修复只写方面；新功能引入的修复并入功能。
禁止路径、文件名、代码、秘密、授权、具体故障或无依据的发布结论。无成果的周省略该键。
无新对话时仍需返回 items 和 events，例如：
{"items":{},"events":[],"weeklySummaries":{"2026-12-21":"完善选片工具的批量导出与筛选能力，改善界面稳定性。"}}。"""

_ASPECTS = {"GUI", "运行时错误处理", "性能", "数据", "集成", "工程", "其他"}
_ACTIONS = {"feature": "新增", "change": "调整", "fix": "修复"}
_KINDS = _ACTIONS.keys() | {"regression"}
_MAX_ROWS = 64
_MAX_STATE = 6800


class _Entry(NamedTuple):
    day: date
    at: int
    kind: str
    aspect: str
    title: str


def _date(day):
    if not isinstance(day, str) or (parsed := date.fromisoformat(day)).isoformat() != day:
        raise ValueError("invalid timeline date")
    return parsed


def _entry(day, at, kind, aspect, title):
    if (type(at) is not int or not 0 <= at < 10**15
            or not isinstance(kind, str) or kind not in _KINDS
            or not isinstance(aspect, str) or aspect not in _ASPECTS
            or not isinstance(title, str) or len(title) > 32 or len(title.strip()) < 2 or not title.isprintable()):
        raise ValueError("invalid timeline entry")
    return _Entry(day, at, kind, aspect, validate_body(title, external=True))


def _event(row, day):
    if not isinstance(row, list) or len(row) != 4 or not isinstance(row[0], str):
        raise ValueError("invalid timeline event")
    stamp = row[0] if day is None else f"{day} {row[0]}"
    fmt = "%Y-%m-%d %H:%M"
    minute = datetime.strptime(stamp, fmt)
    if minute.strftime(fmt) != stamp:
        raise ValueError("invalid timeline time")
    return _entry(minute.date(), int(minute.timestamp()) * 1000, *row[1:])


def _monday(day):
    return day - timedelta(days=day.weekday())


def _cutoff(today):
    year, month = (today.year, today.month - 1) if today.month > 1 else (today.year - 1, 12)
    return date(year, month, min(today.day, monthrange(year, month)[1]))


def _load(previous, today):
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
    entries = [_entry(_date(day), *fields) for day, *fields in rows]
    if any(row.kind == "regression" or row.kind == "fix" and row.title != "问题" for row in entries):
        raise ValueError("unexpected timeline repair details")
    _check_weeks(weeks)
    # Weekly prose expires once its Sunday leaves the calendar month.
    cutoff = _cutoff(today)
    return entries, {k: v for k, v in weeks.items() if date.fromisoformat(k) + timedelta(days=6) >= cutoff}


def _check_weeks(weeks):
    if not isinstance(weeks, dict) or len(weeks) > 5:
        raise ValueError("invalid weeks")
    for start, text in weeks.items():
        if (_date(start).weekday() != 0 or not isinstance(text, str)
                or len(text) > 120 or not text.isprintable()):
            raise ValueError("invalid weekly summary")
        validate_body(text, external=True)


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
    entries, weeks = _load(previous, today)
    return _daily(entries, today, weeks), weeks


def context(previous, payload, today, *, final):
    """Share recent daily details with the week close without repeating sealed prose."""
    if "date" in payload:
        batch_days = {_date(payload["date"])}
    else:
        batch_days = {_date(row[0][:10]) for group in payload.get("conversations", [])
                      for rows in group.values() for row in rows}
    # Include the three days preceding yesterday when settling its conversations.
    yesterday = today - timedelta(days=1)
    end = yesterday if yesterday in batch_days else today
    entries, weeks = _active(previous, end)
    days = _days(entries)
    recent, requests = [], {}

    def request(day):
        start = _monday(day)
        key = start.isoformat()
        if not final or start >= _monday(today) or key in weeks or day < _cutoff(today):
            return None
        return requests.setdefault(key, dict(start=key, end=(start + timedelta(days=6)).isoformat(),
                                             days={}, recentDates=[]))

    for day, text in days.items():
        week = request(day)
        if end - timedelta(days=3) <= day < end:
            recent.append(f"{day} · {text}")
            if week:
                week["recentDates"].append(day.isoformat())
        elif week:
            week["days"][day.isoformat()] = text
    for day in batch_days:
        request(day)
    fields = {"recent": "\n".join(recent)} if recent else {}
    if requests:
        fields["weeksToSummarize"] = [requests[k] for k in sorted(requests)]
    return fields


def merge(previous: str, events: list, day: str | None, today: date, *, summaries=None, final=True) -> str:
    """Keep minute precision in local time and seal only completed weeks."""
    if not isinstance(events, list):
        raise ValueError("invalid timeline batch")
    entries, weeks = _load(previous, today)
    entries.extend(_event(event, day) for event in events)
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
