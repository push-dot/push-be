"""The picture rule: the common rule, then every long run of digits.

The reader drops one digit of a row of equal digits; the number is then no card any more, but must not be kept.
"""
from __future__ import annotations

import re

from app.domain import sensitive_numbers as common

_DASH = r" .\-~‐-―−"
_SEP = rf"[{_DASH}]*"
# 6 or more digits, one misread letter allowed between two of them and at either end.
_RUN = re.compile(rf"[A-Za-z|]?\d(?:{_SEP}(?:[OoIlB|]{_SEP})?\d){{5,}}[OoIlB|]?")
_START = r"(?<!\d)(?<!\d[.\-])"
_END = r"(?!\d)(?![.\-]\d)"
_KEPT = re.compile(
    _START
    + r"(?:"
    # A date: 2019.03, 2021-05-30, 2021. 05. 30
    + r"(?:19|20)\d\d([.\-/]) ?(?:0?[1-9]|1[0-2])(?:\1 ?(?:0?[1-9]|[12]\d|3[01]))?"
    # A phone number: 01x, 02, 0xx, +82
    + r"|(?:\+82[ .\-]?0?\d{1,2}|01[016789]|02|0[3-9]\d)[ .\-]?\d{3,4}[ .\-]?\d{4}"
    # A business number
    + r"|\d{3}-\d\d-\d{5}"
    + r")"
    + _END
)
# The words are those of the common rule, so both name a kind the same way.
_WORDS = (
    ("RESIDENT_NUMBER", common._RESIDENT_WORD),
    ("PASSPORT", common._PASSPORT_WORD),
    ("DRIVER_LICENCE", common._LICENCE_WORD),
    ("CARD", common._CARD_WORD),
    ("ACCOUNT", common._ACCOUNT_WORD),
    ("HEALTH_INSURANCE", common._HEALTH_WORD),
    ("SSN", common._SSN_WORD),
)
# How far before a run its word may stand.
_BESIDE = 20


def _kind_beside(text: str, start: int) -> str | None:
    lead = text[max(0, start - _BESIDE) : start]
    near = [(len(lead) - match.end(), kind) for kind, words in _WORDS for match in words.finditer(lead)]
    return min(near)[1] if near else None


def _runs(line: str) -> list[tuple[int, int]]:
    """Runs of one line, outside what is kept."""
    spans, at = [], 0
    for kept in _KEPT.finditer(line):
        spans.append((at, kept.start()))
        at = kept.end()
    spans.append((at, len(line)))
    return [match.span() for low, high in spans for match in _RUN.finditer(line, low, high)]


def mask_picture(lines: list[str]) -> tuple[list[str], list[str]]:
    """The lines with their numbers hidden, and the kinds found. Each line keeps its length."""
    joined = "\n".join(lines)
    masked, kinds = common.mask_sensitive(joined)
    found, out, at = set(kinds), list(masked), 0
    for line in masked.split("\n"):
        for start, end in _runs(line):
            if kind := _kind_beside(joined, at + start):
                found.add(kind)
            hidden = ["*" if char.isalnum() or char == "|" else char for char in out[at + start : at + end]]
            out[at + start : at + end] = hidden
        at += len(line) + 1
    return "".join(out).split("\n") if lines else [], [kind for kind in common.SENSITIVE_KINDS if kind in found]
