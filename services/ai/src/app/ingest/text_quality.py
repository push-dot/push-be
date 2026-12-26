from __future__ import annotations

import unicodedata
from typing import Final

READABLE: Final = "READABLE"
UNREADABLE: Final = "UNREADABLE"

MIN_TEXT_CHARS: Final = 20
MAX_CONTROL_RATIO: Final = 0.05
MAX_REPLACEMENT_RATIO: Final = 0.01
_CONTROL_CATEGORIES: Final = frozenset({"Cc", "Cf", "Cs", "Co", "Cn"})


def normalize(text: str) -> str:
    return "".join(text.split())


def assess_text_quality(text: str) -> str:
    compact = normalize(text)
    if len(compact) < MIN_TEXT_CHARS:
        return UNREADABLE
    controls = sum(1 for ch in compact if unicodedata.category(ch) in _CONTROL_CATEGORIES)
    if controls / len(compact) > MAX_CONTROL_RATIO:
        return UNREADABLE
    if compact.count("�") / len(compact) > MAX_REPLACEMENT_RATIO:
        return UNREADABLE
    return READABLE
