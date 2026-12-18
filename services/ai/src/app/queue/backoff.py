"""Retry delays: Retry-After for 429, full-jitter exponential backoff otherwise.

Chat turns retry within two minutes in total; background jobs keep the long ladder.
"""

import random

_STEPS = (30, 120, 600, 3600)
CHAT_RETRY_CAP_S = 40  # three chat retries at most -> 120 s in total
_CHAT_BASE_S = 5


def backoff_seconds(attempt: int) -> int:
    index = max(0, min(attempt, len(_STEPS)) - 1)
    return _STEPS[index]


def _status(err: BaseException) -> int | None:
    status = getattr(err, "status_code", None)
    if status is None:
        status = getattr(getattr(err, "response", None), "status_code", None)
    return status if isinstance(status, int) else None


def _retry_after(err: BaseException) -> float | None:
    headers = getattr(getattr(err, "response", None), "headers", None) or {}
    raw = headers.get("retry-after") or headers.get("Retry-After")
    try:
        return max(0.0, float(raw)) if raw is not None else None
    except (TypeError, ValueError):
        return None


def retry_delay(err: BaseException, attempt: int, job_type: str) -> float | None:
    """Seconds to wait before the next try, or None when the job should fail now."""
    chat = job_type == "chat"
    if _status(err) == 429:
        after = _retry_after(err)
        if after is not None:
            return None if chat and after > CHAT_RETRY_CAP_S else after
    if chat:
        return random.uniform(0, min(CHAT_RETRY_CAP_S, _CHAT_BASE_S * 2 ** max(0, attempt - 1)))
    return random.uniform(0, backoff_seconds(attempt))
