"""Whether pictures are read. The same rule as services/code-api/src/picture-from.ts.
db/tests/picture-reader-from-cases.json holds both to it.

The servers that store a picture turn the gate on one minute early. This service turns on
at 00:00 KST of the day, so a picture is refused when the clocks disagree.
"""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta, timezone

KST = timezone(timedelta(hours=9))


def start_of(value: str | None) -> datetime | None:
    """00:00 KST of a real day, or None when the value is empty or not a date."""
    day = (value or "").strip()
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day):
        return None
    try:
        parsed = date.fromisoformat(day)
    except ValueError:
        return None
    return datetime(parsed.year, parsed.month, parsed.day, tzinfo=KST)


def on(value: str | None, now: datetime) -> bool:
    """True from 00:00 KST of the day. Empty, not a date, or still ahead is false."""
    start = start_of(value)
    return start is not None and now >= start
