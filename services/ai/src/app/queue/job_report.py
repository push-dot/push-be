"""The one line a failed job leaves: its type, id and attempt, never the text of the error (framework/error_log.py)."""

from __future__ import annotations

import logging
from typing import Any

from app.domain.errors import DomainError
from app.framework.error_log import failure_level


def report_job(logger: logging.Logger, job: dict[str, Any], err: BaseException) -> None:
    """For a job that ends FAILED or DEAD. A refusal of ours (4xx) is no report, and a provider failure was
    logged by provider_failure where it happened."""
    if isinstance(err, DomainError) and (err.status < 500 or (err.details or {}).get("cause")):
        return
    logger.log(failure_level(err), "job failed type=%s id=%s attempt=%s",
               job.get("type") or "chat", job.get("id"), attempt_of(job), exc_info=err)


def attempt_of(job: dict[str, Any]) -> int:
    """The queue counts `attempts` before this one; the in-process chat job holds this one in `attempt`."""
    return int(job.get("attempt") or int(job.get("attempts") or 0) + 1)
