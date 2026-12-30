"""How long a job in a resume lasted. Pure: the caller passes today. No clock and no I/O."""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date
from typing import Any

# A whole-year claim is right at months//12, one month under that, or the rounded year.
_SKIP = frozenset({"quote", "sentence", "source", "sources", "path", "url"})
_CAP = 20
_YEAR = r"(?:19|20)\d{2}"
_MON = r"(?:0?[1-9]|1[0-2])"
_DAY = r"(?:0?[1-9]|[12]\d|3[01])"
_NAME = (
    "January|February|March|April|May|June|July|August|September|October|November|December|"
    "Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec"
)
_MONTH = re.compile(
    rf"(?<!\d)(?:(?P<y1>{_YEAR})[.\-/](?P<m1>{_MON})(?:[.\-/]{_DAY})?"
    rf"|(?P<y2>{_YEAR})\s*년\s*(?P<m2>{_MON})\s*월(?:\s*{_DAY}\s*일)?"
    rf"|(?P<m4>{_MON})/(?P<y4>{_YEAR}))(?!\d)"
    rf"|(?<![A-Za-z])(?P<name>{_NAME})\.?,?\s+(?:{_DAY}(?:st|nd|rd|th)?,?\s+)?(?P<y3>{_YEAR})(?!\d)",
    re.IGNORECASE,
)
_NOW = re.compile(
    r"(?<![A-Za-z가-힣])(?:(?:현재|지금|오늘|재직\s*중)(?:\s*까지)?"
    r"|(?:present|now|today|current|ongoing)(?![A-Za-z]))(?![A-Za-z가-힣])",
    re.IGNORECASE,
)
_GAP = re.compile(
    r"\s*(?:[~\u2013\u2014\-]|부터|(?<![A-Za-z])(?:to|until|through)(?![A-Za-z]))\s*",
    re.IGNORECASE,
)
_SINCE = re.compile(r"(?<![A-Za-z])since\s*$", re.IGNORECASE)
_FROM = re.compile(r"\s*부터")
_TAIL = re.compile(r"\s*(?:[,\u00b7\u30fb]\s*)?\(([^)]*)\)")
_SEP = re.compile(r"\s*[,\u00b7\u30fb|]\s*")
_STOP = re.compile(r"\s*(?:$|[\n.,;)\]|\u00b7\u30fb|])")
_WORDS = {name: index for index, name in enumerate(
    ("one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"), 1)}
_NUM = r"(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)"
_PHRASE = re.compile(
    r"(?:약\s*)?(?:\d+\s*년(?:\s*\d+\s*개월)?|\d+\s*개월)"
    rf"|(?:about\s+)?(?:{_NUM}\s*\+?\s*years?(?:\s+{_NUM}\s+months?)?|{_NUM}\s+months?)",
    re.IGNORECASE,
)
_KO_LEN = re.compile(
    r"^\s*(?:약\s*)?(?:(?P<y>\d+)\s*년(?:\s*(?P<m>\d+)\s*개월)?|(?P<only>\d+)\s*개월)\s*$")
_EN_LEN = re.compile(
    rf"^\s*(?:about\s+)?(?:(?P<y>{_NUM})\s*\+?\s*years?(?:\s+(?P<m>{_NUM})\s+months?)?"
    rf"|(?P<only>{_NUM})\s+months?)\s*$",
    re.IGNORECASE,
)
_NAMES = {
    "january": 1, "jan": 1, "february": 2, "feb": 2, "march": 3, "mar": 3, "april": 4, "apr": 4,
    "may": 5, "june": 6, "jun": 6, "july": 7, "jul": 7, "august": 8, "aug": 8,
    "september": 9, "sept": 9, "sep": 9, "october": 10, "oct": 10, "november": 11, "nov": 11,
    "december": 12, "dec": 12,
}


@dataclass(frozen=True)
class _Token:
    start: int
    end: int
    kind: str
    year: int
    month: int


@dataclass(frozen=True)
class _Period:
    start: int
    end: int
    opened: tuple[int, int]
    closed: tuple[int, int]
    ongoing: bool
    alone: bool
    months: int


def _month_of(match: re.Match[str]) -> tuple[int, int]:
    if match.group("y1"):
        return int(match.group("y1")), int(match.group("m1"))
    if match.group("y2"):
        return int(match.group("y2")), int(match.group("m2"))
    if match.group("name"):
        return int(match.group("y3")), _NAMES[match.group("name").lower()]
    return int(match.group("y4")), int(match.group("m4"))


def _tokens(text: str) -> list[_Token]:
    found = [_Token(match.start(), match.end(), "month", *_month_of(match)) for match in _MONTH.finditer(text)]
    found += [_Token(match.start(), match.end(), "now", 0, 0) for match in _NOW.finditer(text)]
    found.sort(key=lambda token: (token.start, token.start - token.end))
    kept: list[_Token] = []
    cursor = -1
    for token in found:
        if token.start < cursor:
            continue
        kept.append(token)
        cursor = token.end
    return kept


def _count(opened: tuple[int, int], closed: tuple[int, int]) -> int:
    return (closed[0] - opened[0]) * 12 + (closed[1] - opened[1]) + 1


def _at(tokens: list[_Token], pos: int) -> tuple[int, _Token] | None:
    for index, token in enumerate(tokens):
        if token.start == pos:
            return index, token
        if token.start > pos:
            return None
    return None


def _find(text: str, today: date) -> list[_Period]:
    tokens = _tokens(text)
    current = (today.year, today.month)
    used: set[int] = set()
    found: list[_Period] = []
    for index, token in enumerate(tokens):
        if index in used or token.kind != "month":
            continue
        opened = (token.year, token.month)
        gap = _GAP.match(text, token.end)
        nxt = _at(tokens, gap.end()) if gap else None
        if nxt is not None and gap is not None:
            end_index, end = nxt
            ongoing = end.kind == "now"
            closed = current if ongoing else (end.year, end.month)
            if opened <= current and opened <= closed:
                found.append(_Period(token.start, end.end, opened, closed, ongoing, False, _count(opened, closed)))
                used.add(index)
                used.add(end_index)
            continue
        before = text[max(0, token.start - 16):token.start]
        if opened <= current and (_SINCE.search(before) or _FROM.match(text, token.end)):
            found.append(_Period(
                token.start, token.end, opened, current, False, True, _count(opened, current)))
            used.add(index)
    return found


def _ko(months: int) -> str:
    years, rest = divmod(months, 12)
    if years and rest:
        return f"{years}년 {rest}개월"
    return f"{years}년" if years else f"{rest}개월"


def _en(months: int) -> str:
    years, rest = divmod(months, 12)
    parts: list[str] = []
    if years:
        parts.append("1 year" if years == 1 else f"{years} years")
    if rest:
        parts.append("1 month" if rest == 1 else f"{rest} months")
    return " ".join(parts)


def _length(months: int) -> str:
    return f"{months}개월 ({_ko(months)} / {_en(months)})"


def _line(period: _Period) -> str:
    start = f"{period.opened[0]:04d}-{period.opened[1]:02d}"
    if period.alone:
        return f"- {start}부터 오늘까지 이어진다면: {_length(period.months)}"
    if period.ongoing:
        return f"- {start} ~ 오늘: {_length(period.months)}"
    return f"- {start} ~ {period.closed[0]:04d}-{period.closed[1]:02d}: {_length(period.months)}"


def length_note(text: str, today: date) -> str:
    """One line per different period, at most 20. Empty when the text has no period."""
    lines: list[str] = []
    seen: set[tuple[tuple[int, int], tuple[int, int], bool, bool]] = set()
    for period in _find(text or "", today):
        key = (period.opened, period.closed, period.ongoing, period.alone)
        if key in seen:
            continue
        seen.add(key)
        lines.append(_line(period))
        if len(lines) == _CAP:
            break
    return "\n".join(lines)


def _number(raw: str) -> int | None:
    return int(raw) if raw.isdigit() else _WORDS.get(raw.lower())


def _read_length(text: str) -> tuple[int, bool, bool, bool] | None:
    """(stated months, whole years, korean, months-only form). None when it is not a length."""
    korean = _KO_LEN.match(text)
    match = korean or _EN_LEN.match(text)
    if match is None:
        return None
    only = match.group("only")
    if only is not None:
        stated = _number(only)
        return None if stated is None else (stated, False, korean is not None, True)
    years = _number(match.group("y") or "")
    if years is None:
        return None
    months = match.group("m")
    if months is None:
        return years * 12, True, korean is not None, False
    rest = _number(months)
    return None if rest is None else (years * 12 + rest, False, korean is not None, False)


def _right(stated: int, actual: int, whole: bool) -> bool:
    if whole:
        return stated // 12 in {actual // 12, (actual - 1) // 12, (actual + 6) // 12}
    return abs(stated - actual) <= 1


def _say(months: int, korean: bool, months_only: bool) -> str:
    if months_only:
        if korean:
            return f"{months}개월"
        return "1 month" if months == 1 else f"{months} months"
    return _ko(months) if korean else _en(months)


def _in_word(char: str) -> bool:
    return (char.isascii() and char.isalnum()) or "가" <= char <= "힣"


def _bracket(text: str, pos: int) -> tuple[int, int, tuple[int, bool, bool, bool]] | None:
    tail = _TAIL.match(text, pos)
    if tail is None:
        return None
    read = _read_length(tail.group(1))
    return None if read is None else (tail.start(1), tail.end(1), read)


def _after(text: str, pos: int) -> tuple[int, int, tuple[int, bool, bool, bool]] | None:
    sep = _SEP.match(text, pos)
    if sep is None:
        return None
    match = _PHRASE.match(text, sep.end())
    if match is None or _STOP.match(text, match.end()) is None:
        return None
    read = _read_length(match.group(0))
    return None if read is None else (match.start(), match.end(), read)


def _leading(text: str, start: int) -> tuple[int, int, tuple[int, bool, bool, bool]] | None:
    cursor = start
    while cursor > 0 and text[cursor - 1] in " \t":
        cursor -= 1
    if cursor == 0 or text[cursor - 1] != "(":
        return None
    end = cursor - 1
    while end > 0 and text[end - 1] in " \t":
        end -= 1
    picked: tuple[int, tuple[int, bool, bool, bool]] | None = None
    for match in _PHRASE.finditer(text, 0, end):
        if match.end() != end or (match.start() > 0 and _in_word(text[match.start() - 1])):
            continue
        read = _read_length(match.group(0))
        if read is not None:
            picked = (match.start(), read)
    return None if picked is None else (picked[0], end, picked[1])


def _add(
    edits: list[tuple[int, int, str]], text: str, said: str, period: _Period,
    start: int, end: int, read: tuple[int, bool, bool, bool],
) -> None:
    if _right(read[0], period.months, read[1]):
        return
    if not period.ongoing and text[min(start, period.start):max(end, period.end)] in said:
        return
    for old, stop, _words in edits:
        if start < stop and old < end:
            return
    edits.append((start, end, _say(period.months, read[2], read[3])))


def right_lengths(text: str, today: date, said: str = "") -> str:
    """Replace a wrong length next to a period. A start alone, 년차, and the person's own finished words stay."""
    if not text:
        return text
    edits: list[tuple[int, int, str]] = []
    for period in _find(text, today):
        if period.alone:
            continue
        found = _bracket(text, period.end) or _after(text, period.end)
        if found is not None:
            _add(edits, text, said, period, *found)
        lead = _leading(text, period.start)
        if lead is not None:
            _add(edits, text, said, period, *lead)
    for start, end, words in sorted(edits, reverse=True):
        text = f"{text[:start]}{words}{text[end:]}"
    return text


def right_lengths_in(value: Any, today: date, said: str = "") -> Any:
    """The same replacement in every string, except under quote, sentence, source, sources, path and url."""
    if isinstance(value, str):
        return right_lengths(value, today, said)
    if isinstance(value, list):
        return [right_lengths_in(item, today, said) for item in value]
    if isinstance(value, dict):
        return {
            key: item if key in _SKIP else right_lengths_in(item, today, said)
            for key, item in value.items()
        }
    return value
