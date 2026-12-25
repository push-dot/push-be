"""Postgres refuses a zero character and half a surrogate pair, which a web page, a PDF or a model can hand over.

The first is taken out and the second becomes U+FFFD. The TypeScript twin is packages/contracts/src/storable.ts.
"""

from __future__ import annotations

import json
from typing import Any


def storable_text(text: str) -> str:
    if "\0" in text:
        text = text.replace("\0", "")
    try:
        text.encode()
    except UnicodeEncodeError:
        # Two halves that belong together become their character; a lone one becomes U+FFFD.
        text = text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
    return text


def storable(value: Any) -> Any:
    if isinstance(value, str):
        return storable_text(value)
    if isinstance(value, dict):
        return {storable(key): storable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [storable(item) for item in value]
    return value


def storable_json(value: Any) -> str:
    return json.dumps(storable(value))
