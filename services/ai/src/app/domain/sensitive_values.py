"""What the service does with the rule: the kinds it stores, and a whole JSON value masked."""
from __future__ import annotations

from datetime import datetime
from typing import Any

from .sensitive_numbers import mask_sensitive_numbers


def removal_reason(kinds: list[str]) -> str:
    """What is stored as the reason an original is gone. No number: it held a file nobody had read."""
    if not kinds:
        return "HOLDS_FILES"
    return "RESIDENT_NUMBER" if all(kind == "RESIDENT_NUMBER" for kind in kinds) else "SENSITIVE_NUMBER"


def mask_sensitive_numbers_in(value: Any, now: datetime | None = None) -> Any:
    """The same for every string inside a JSON value; anything else comes back as it is."""
    if isinstance(value, str):
        return mask_sensitive_numbers(value, now)
    if isinstance(value, dict):
        return {key: mask_sensitive_numbers_in(item, now) for key, item in value.items()}
    if isinstance(value, list):
        return [mask_sensitive_numbers_in(item, now) for item in value]
    return value
