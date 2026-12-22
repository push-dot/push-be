"""Resident and foreigner registration numbers are masked before anything is stored.

The TypeScript twin is packages/contracts/src/resident-number.ts; both pass resident-number-vectors.json.
"""
from __future__ import annotations

import re
from datetime import UTC, date, datetime
from typing import Any

_NUMBER = re.compile(
    r"https?://\S+|(?<![0-9])(?<![0-9][-.])([0-9]{2})([0-9]{2})([0-9]{2})"
    r"([ \t\u00a0]?[-‐‑–][ \t\u00a0]?|[ \t\u00a0])?([1-8])[0-9]{6}(?!-?[0-9])")
_OTHER_NUMBER = re.compile(
    r"주문|계좌|카드|송장|등기|전화|order|account|card|tracking|invoice|tel|phone", re.IGNORECASE)
_RESIDENT = re.compile(r"주민|외국인|resident|rrn", re.IGNORECASE)
# How far before a number a word may stand that says what the number is.
_CONTEXT = 12
_LETTER_BEFORE = re.compile(r"[A-Za-z_]\Z")
_LETTER_AFTER = re.compile(r"[A-Za-z_]")


def _is_birthday(yy: str, mm: str, dd: str, seventh: str, now: datetime) -> bool:
    """A day that exists and has come. Seventh digit 1, 2, 5, 6: 19yy; 3, 4, 7, 8: 20yy."""
    century = 1900 if seventh in "1256" else 2000
    try:
        return date(century + int(yy), int(mm), int(dd)) <= now.date()
    except ValueError:
        return False


def mask_resident_numbers(text: str, now: datetime | None = None) -> str:
    """`900101-1234567` becomes `900101-1******`. The check digit is not used: numbers given out since 2020 have none."""
    moment = now or datetime.now(UTC)

    def mask(match: re.Match[str]) -> str:
        found = match.group()
        yy, mm, dd, gap, seventh = match.groups()
        if yy is None or not _is_birthday(yy, mm, dd, seventh, moment):
            return found
        before = text[max(0, match.start() - _CONTEXT):match.start()]
        if _OTHER_NUMBER.search(before) and not _RESIDENT.search(before):
            return found
        # 13 bare digits are also part of a file name or what a millisecond clock reads.
        if gap is None and (
            _LETTER_BEFORE.search(before)
            or _LETTER_AFTER.match(text, match.end())
            or abs(int(found) / 1000 - moment.timestamp()) < 400 * 86_400
        ):
            return found
        return found[:-6] + "******"

    return _NUMBER.sub(mask, text)


def mask_resident_numbers_in(value: Any) -> Any:
    """The same for every string inside a JSON value; anything else comes back as it is."""
    if isinstance(value, str):
        return mask_resident_numbers(value)
    if isinstance(value, dict):
        return {key: mask_resident_numbers_in(item) for key, item in value.items()}
    if isinstance(value, list):
        return [mask_resident_numbers_in(item) for item in value]
    return value
