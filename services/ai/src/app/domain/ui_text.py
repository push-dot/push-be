"""English for the fixed Korean text the server writes itself (cards, status lines, set replies).

The flows keep their Korean text as the stored truth; this runs where text leaves for the user.
resources/ui_text_en.json maps the Korean text to English: `{}` stands for any text, `{n}` for a
number, and the English side numbers them {0}, {1}. Text that is not in the table stays as it is.
"""

from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path
from typing import Any

from app.harness.tense import finished_summary

_TABLE = Path(__file__).resolve().parents[1] / "resources" / "ui_text_en.json"
_SLOT = re.compile(r"(\{n?\})")
_HANGUL = re.compile(r"[가-힣]")
_MARK = re.compile(r"^(\s*(?:[•\-]|\d+\.)\s+)(.+)$", re.DOTALL)
_LINK = re.compile(r"\[([^\]]+)\](\([^)]*\))")
_SEPARATORS = ("\n", ". ", "! ", " · ", ", ", ": ")
# The user's own words and file contents, never server text.
_USER_KEYS = frozenset(
    {
        "id",
        "lines",
        "missing",
        "keywords",
        "result",
        "operation",
        "sources",
        "path",
        "a2ui",
    }
)


class Verbatim(str):
    """Text of the user or of a tool call. english() leaves it alone."""


def _pattern(korean: str) -> re.Pattern[str]:
    # A slot stops at " · ", which joins separate pieces of text.
    slots = {"{}": "((?:(?! · ).)+?)", "{n}": r"([+\-]?[\d.,]+)"}
    parts = (slots.get(part) or re.escape(part) for part in _SLOT.split(korean))
    return re.compile("".join(parts), re.DOTALL)


@lru_cache(maxsize=1)
def _table() -> tuple[dict[str, str], list[tuple[re.Pattern[str], str]]]:
    raw: dict[str, str] = json.loads(_TABLE.read_text(encoding="utf-8"))
    exact, patterns = {}, []
    for korean, english in raw.items():
        if _SLOT.search(korean):
            for said in dict.fromkeys((korean, finished_summary(korean))):
                patterns.append((len(_SLOT.sub("", said)), _pattern(said), english))
        else:
            exact[korean] = english
            exact.setdefault(finished_summary(korean), english)
    patterns.sort(key=lambda item: -item[0])
    return exact, [(pattern, english) for _size, pattern, english in patterns]


def english_text(text: str) -> str:
    if not _HANGUL.search(text):
        return text
    exact, patterns = _table()
    body = text.strip()
    if body in exact:
        return text.replace(body, exact[body])
    marked = _MARK.match(text)
    if marked:
        return marked[1] + english_text(marked[2])
    if "\n" not in body:
        for pattern, english in patterns:
            found = pattern.fullmatch(body)
            if found:
                slots = (english_text(part) for part in found.groups())
                return text.replace(body, english.format(*slots))
    if _LINK.search(text):
        text = _LINK.sub(lambda link: f"[{english_text(link[1])}]{link[2]}", text)
    for mark in _SEPARATORS:
        if mark in text:
            # A sentence keeps its full stop, so it still matches the table.
            tail = mark.rstrip() if mark in (". ", "! ") else ""
            parts = text.split(mark)
            return mark[len(tail) :].join(
                english_text(part + (tail if index < len(parts) - 1 else ""))
                for index, part in enumerate(parts)
            )
    return text


def in_lang(text: str, lang: str) -> str:
    return english_text(text) if lang == "en" else text


def text_lang(text: str) -> str:
    return "ko" if _HANGUL.search(text) else "en"


async def lang_of_user(q: Any, user_id: Any) -> str:
    locale = await q.fetchval("SELECT locale FROM users WHERE id = $1", user_id)
    return "en" if isinstance(locale, str) and locale.startswith("en") else "ko"


def english(value: Any) -> Any:
    """`value` with every fixed Korean string in English, except under the user's own keys."""
    if isinstance(value, Verbatim):
        return value
    if isinstance(value, str):
        return english_text(value)
    if isinstance(value, list):
        return [english(item) for item in value]
    if isinstance(value, dict):
        return {key: item if key in _USER_KEYS else english(item) for key, item in value.items()}
    return value
