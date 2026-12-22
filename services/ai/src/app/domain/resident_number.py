"""Resident and foreigner registration numbers are masked before anything is stored.

The TypeScript twin is packages/contracts/src/resident-number.ts; both pass resident-number-vectors.json.
"""
from __future__ import annotations

import re
from collections.abc import Iterator
from datetime import UTC, date, datetime
from typing import Any

_NUMBER = re.compile(
    r"https?://\S+|(?<![0-9])(?<![0-9][-.])([0-9]{2})([0-9]{2})([0-9]{2})"
    r"([ \t\u00a0]?[-‐‑–][ \t\u00a0]?|[ \t\u00a0])?([1-8])[0-9]{6}(?!-?[0-9])")
_OTHER_NUMBER = re.compile(
    r"주문|계좌|카드|송장|등기|법인|전화|바코드|상품|order|account|card|tracking|invoice|tel|phone|barcode|isbn", re.IGNORECASE)
_RESIDENT = re.compile(r"주민|외국인|resident|rrn", re.IGNORECASE)
# How far before a number a word may stand that says what the number is.
_CONTEXT = 12
_COMPANY_KINDS = {"11", "12", "13", "14", "15", "21", "22", "31"}
_LETTER_BEFORE = re.compile(r"[A-Za-z_]\Z")
_LETTER_AFTER = re.compile(r"[A-Za-z_]")


def _is_birthday(yy: str, mm: str, dd: str, seventh: str, now: datetime) -> bool:
    """A day that exists, has come and is at most 100 years back. Seventh digit 1, 2, 5, 6: 19yy; 3, 4, 7, 8: 20yy."""
    year = (1900 if seventh in "1256" else 2000) + int(yy)
    try:
        return date(year, int(mm), int(dd)) <= now.date() and year >= now.year - 100
    except ValueError:
        return False


def _is_company(digits: str) -> bool:
    """A company's registration number has the same form: court (4, from 1101 to 28xx), kind of company (2), serial (6),
    check digit. Seoul's start with 110111, which also reads as a day."""
    total = sum(int(digit) * (1 + at % 2) for at, digit in enumerate(digits[:12]))
    return "11" <= digits[:2] <= "28" and digits[4:6] in _COMPANY_KINDS and int(digits[12]) == -total % 10


def _numbers(text: str, now: datetime | None) -> Iterator[re.Match[str]]:
    moment = now or datetime.now(UTC)
    for match in _NUMBER.finditer(text):
        yy, mm, dd, gap, seventh = match.groups()
        if yy is None or not _is_birthday(yy, mm, dd, seventh, moment):
            continue
        before = text[max(0, match.start() - _CONTEXT):match.start()]
        other = _OTHER_NUMBER.search(before) or _is_company(re.sub(r"[^0-9]", "", match.group()))
        if other and not _RESIDENT.search(before):
            continue
        # 13 bare digits are also part of a file name or what a millisecond clock reads.
        if gap is None and (
            _LETTER_BEFORE.search(before)
            or _LETTER_AFTER.match(text, match.end())
            or abs(int(match.group()) / 1000 - moment.timestamp()) < 400 * 86_400
        ):
            continue
        yield match


def mask_resident_numbers(text: str, now: datetime | None = None) -> str:
    """`900101-1234567` becomes `900101-1******`. The check digit is not used: numbers given out since 2020 have none."""
    parts, at = [], 0
    for match in _numbers(text, now):
        parts += [text[at:match.end() - 6], "******"]
        at = match.end()
    return "".join([*parts, text[at:]])


def mask_resident_numbers_in(value: Any) -> Any:
    """The same for every string inside a JSON value; anything else comes back as it is."""
    if isinstance(value, str):
        return mask_resident_numbers(value)
    if isinstance(value, dict):
        return {key: mask_resident_numbers_in(item) for key, item in value.items()}
    if isinstance(value, list):
        return [mask_resident_numbers_in(item) for item in value]
    return value
