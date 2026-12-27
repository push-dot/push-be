"""How sensitive_numbers reads a text: the folding of its characters and the reading of a link.

The TypeScript twin is packages/contracts/src/sensitive-fold.ts. The picture reader's image takes both files of the rule.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from urllib.parse import unquote_to_bytes


@dataclass
class Folded:
    """`at[i]`..`to[i]`: where folded character i stands in the original. `coded`: it was percent-encoded there."""

    text: str
    at: list[int] | range
    to: list[int] | range
    coded: set[int] = field(default_factory=set)
    # The same text where the signs that may stand between two numbers part them.
    parted: str = ""
    # Where a long number stands beside such a sign.
    near: list[tuple[int, int]] = field(default_factory=list)


def rule(pattern: str, flags: int = 0) -> re.Pattern[str]:
    """`\\d` means 0-9 only, as in the TypeScript twin."""
    return re.compile(pattern, re.ASCII | flags)


def _fold_table() -> dict[int, str]:
    table = {code: chr(code - 0xFEE0) for code in range(0xFF01, 0xFF5F)}
    table |= {code: str((code - 0x1D7CE) % 10) for code in range(0x1D7CE, 0x1D800)}
    table |= {base + digit: str(digit) for base in (0x660, 0x6F0) for digit in range(10)}
    spaces = (0x09, 0xA0, 0x1680, *range(0x2000, 0x200B), 0x202F, 0x205F, 0x3000)
    for sign, codes in (("-", (*range(0x2010, 0x2016), 0x2212, 0x30FC, 0xFE58, 0xFE63, 0xFF70)), (".", (0xB7, 0x30FB, 0x2024)),
                        ("/", (0x2215,)), ("~", (0x223C, 0x301C)), (" ", spaces)):
        table |= dict.fromkeys(codes, sign)
    return table


_TABLE = _fold_table()
_INVISIBLE_CHARS = frozenset("\u200b\u200c\u200d\u2060\ufeff\u00ad")
_INVISIBLE = re.compile("[\u200b\u200c\u200d\u2060\ufeff\u00ad]")
# A dot, slash, tilde or underscore between digits is the same sign as a dash. The digit before is kept by the match.
_BETWEEN = re.compile(r"([0-9] {0,3})[._~/](?= {0,3}[0-9])")
# A dot parts numbers only beside a number with its own dash or space: a decimal stays one number.
_DOT = re.compile(r"(?<=[0-9])\.(?=[0-9])")
_DASHED_BEFORE = re.compile(r"[0-9][ -][0-9]{1,16}\Z")
_DASHED_BEHIND = re.compile(r"[0-9]{1,16}[ -][0-9]")
# No number shorter than 9 digits is hidden by its neighbour, so without one beside a sign one search is enough.
_LONG_BESIDE = re.compile(r"(?:[0-9][ \n\r|-]{0,8}){8}[0-9] {0,3}[._~/] {0,3}[0-9]|[0-9] {0,3}[._~/] {0,3}(?:[0-9][ \n\r|-]{0,8}){8}[0-9]")


# Text searched on each side of a place: the word of a number and the rest of it stand within this.
AROUND = 200
# For the look at a number's length only: an encoded digit is that digit, any other code a sign.
_CODE = re.compile(r"%(?:3([0-9])|[0-9a-fA-F]{2})")


def _places(plain: str) -> list[tuple[int, int]]:
    """Where to search the parted text, close places taken together."""
    places: list[tuple[int, int]] = []
    for match in _LONG_BESIDE.finditer(_CODE.sub(lambda code: "-" * (len(code[0]) - 1) + (code[1] or "-"), plain)):
        if places and match.start() - places[-1][1] <= 2 * AROUND:
            places[-1] = (places[-1][0], match.end())
        else:
            places.append(match.span())
    return places


def _part(text: str) -> str:
    def dot(match: re.Match[str]) -> str:
        at = match.start()
        dashed = _DASHED_BEFORE.search(text, max(0, at - 20), at) or _DASHED_BEHIND.match(text, at + 1)
        return "." if dashed else "-"

    return _DOT.sub(dot, text)


def fold(text: str) -> Folded:
    if _INVISIBLE.search(text):
        at: list[int] | range = [index for index, char in enumerate(text) if char not in _INVISIBLE_CHARS]
        to: list[int] | range = [index + 1 for index in at]
        kept = _INVISIBLE.sub("", text)
    else:
        at, to, kept = range(len(text)), range(1, len(text) + 1), text
    plain = kept.translate(_TABLE)
    joined = _BETWEEN.sub(r"\1-", plain)
    near = _places(plain) if joined != plain else []
    return Folded(joined, at, to, parted=_part(plain) if near else joined, near=near)


_PERCENT = rule(r"%([0-9a-fA-F]{2})")
_PERCENTS = rule(r"(?:%[0-9a-fA-F]{2})+")
_LINK_SIGN = rule(r"(?<=\d)[._~](?=\d{7}(?!\d))")


def _percent_decoded(raw: str) -> str:
    """The one character of the Basic Multilingual Plane these percent signs stand for, else nothing."""
    if not _PERCENTS.fullmatch(raw):
        return ""
    try:
        decoded = unquote_to_bytes(raw).decode("utf-8")
    except UnicodeDecodeError:
        return ""
    return decoded if len(decoded) == 1 and ord(decoded) < 0x10000 else ""


def decode_link(folded: Folded, view: str, start: int, end: int) -> Folded:
    """A link with its percent-encoding read: each decoded character remembers the three or more it stood for."""
    link = view[start:end]
    chars: list[str] = []
    at: list[int] = []
    to: list[int] = []
    coded: set[int] = set()
    index = 0
    while index < len(link):
        head = _PERCENT.match(link, index)
        if head:
            lead = int(head[1], 16)
            size = 1 if lead < 0x80 else 4 if lead >= 0xF0 else 3 if lead >= 0xE0 else 2
            raw = link[index:index + 3 * size]
            decoded = _percent_decoded(raw)
            if decoded:
                coded.add(len(chars))
                chars.append(decoded.translate(_TABLE))
                at.append(folded.at[start + index])
                to.append(folded.to[start + index + len(raw) - 1])
                index += len(raw)
                continue
        chars.append(link[index])
        at.append(folded.at[start + index])
        to.append(folded.to[start + index])
        index += 1
    return Folded(_LINK_SIGN.sub("-", "".join(chars)), at, to, coded)
