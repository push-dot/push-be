"""Blocks a write whose arguments carry a 주민등록번호, a payment card or a bank account.

The check runs on the server before the tool executes, so a model cannot send such a value out
through a post, a message, a form field or a URL. Values are never returned or logged.
"""
from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

from app.domain.sensitive_numbers import mask_sensitive

_MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
_RRN = re.compile(
    r"(?<![\d-])(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])[-\s]?([1-8])\d{6}(?![\d-])")
_CARD = re.compile(r"(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])")
# Korean bank accounts: 2-6 digits, one to three middle groups, then 4-8 digits,
# or 10-16 bare digits. A UUID's digit groups are not an account number.
_ACCOUNT = re.compile(r"(?<![\d-])(?:\d{2,6}(?:-\d{2,6}){1,3}-\d{4,8}|\d{10,16})(?![\d-])")
_PHONE = re.compile(r"^0\d{1,2}-")
# A value that is one id and nothing else: its digit groups can read as an account number.
_UUID = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)


def _strings(value: Any, out: list[str] | None = None, depth: int = 0) -> list[str]:
    found = [] if out is None else out
    if isinstance(value, str):
        if not _UUID.fullmatch(value):
            found.append(value)
    elif depth < 6 and isinstance(value, Mapping):
        for item in value.values():
            _strings(item, found, depth + 1)
    elif depth < 6 and isinstance(value, (list, tuple, set)):
        for item in value:
            _strings(item, found, depth + 1)
    elif depth < 6 and hasattr(value, "model_dump"):
        _strings(value.model_dump(mode="json"), found, depth + 1)
    return found


def _luhn(digits: str) -> bool:
    total = 0
    double = False
    for char in reversed(digits):
        number = ord(char) - 48
        if double:
            number *= 2
            if number > 9:
                number -= 9
        total += number
        double = not double
    return total % 10 == 0


def _has_rrn(text: str) -> bool:
    for match in _RRN.finditer(text):
        month, day = int(match.group(2)), int(match.group(3))
        if day <= _MONTH_DAYS[month - 1]:
            return True
    return False


def _has_card(text: str) -> bool:
    return any(_luhn(re.sub(r"\D", "", match.group())) for match in _CARD.finditer(text))


def _has_account(text: str) -> bool:
    for match in _ACCOUNT.finditer(text):
        raw = match.group()
        if _PHONE.match(raw):
            continue
        digits = re.sub(r"\D", "", raw)
        if len(digits) == 13 and _has_rrn(raw):
            continue
        # A Social Security number has this shape too; the number rule names it.
        if re.fullmatch(r"\d{3}-\d{2}-\d{4}", raw) and "SSN" in mask_sensitive(raw)[1]:
            continue
        if 13 <= len(digits) <= 19 and _luhn(digits):
            continue
        return True
    return False


def sensitive_kinds(value: Any) -> list[str]:
    """The kinds of sensitive number in a tool argument value, empty when it is safe."""
    text = "\n".join(_strings(value))
    # The one rule also reads full-width digits and other signs between them.
    ruled = mask_sensitive(text)[1]
    kinds = []
    if _has_rrn(text) or "RESIDENT_NUMBER" in ruled or "SSN" in ruled:
        kinds.append("rrn")
    if _has_card(text) or "CARD" in ruled:
        kinds.append("card")
    if _has_account(text) or "ACCOUNT" in ruled:
        kinds.append("account")
    return kinds


def outbound_guard(tool: Any, args: Any = None) -> list[str]:
    """`outbound_guard(args)` or `outbound_guard(tool, args)`: sensitive kinds, empty when safe."""
    return sensitive_kinds(tool if args is None else args)
