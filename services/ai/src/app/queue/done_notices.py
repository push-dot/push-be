"""Telling core that a turn or a document job ended."""

from __future__ import annotations

import asyncio
import logging
import os
from datetime import datetime
from typing import TYPE_CHECKING, Any

import httpx

from app.framework.tasks import spawn
from app.harness.core_client import CoreError, idempotency_key
from app.queue.completion import BACKGROUND_TYPES, doc_done_payload

if TYPE_CHECKING:
    from app.harness.core_client import CoreClient

# The name the worker's lines have always had.
logger = logging.getLogger("app.queue.worker")

_TURN = frozenset({"chat", "employer_ai"})
_warned_core_missing = False


def core_from_env() -> Any:
    global _warned_core_missing
    origin = os.environ.get("CORE_ORIGIN", "").strip()
    token = os.environ.get("INTERNAL_JOB_TOKEN", "").strip()
    secret = os.environ.get("INTERNAL_API_SECRET", "").strip()
    if not origin or not token or not secret:
        if not _warned_core_missing:
            _warned_core_missing = True
            logger.warning("CORE_ORIGIN, INTERNAL_JOB_TOKEN or INTERNAL_API_SECRET is not set; "
                           "ai-done notifications are skipped")
        return None
    from app.harness.core_client import CoreClient

    return CoreClient(origin, secret, job_token=token)


def _outcome(result: object) -> str | None:
    if not isinstance(result, dict):
        return None
    if result.get("awaiting"):
        return "waiting"
    return "done" if "operationId" in result or result.get("silent") is True else None


_notify_retries: set[asyncio.Task[object]] = set()


def _notify_retryable(err: BaseException) -> bool:
    """O-215: 429 and 5xx are retried; other 4xx answers are the caller's fault."""
    if isinstance(err, CoreError):
        return err.status == 429 or err.status >= 500
    if isinstance(err, httpx.HTTPStatusError):
        status = err.response.status_code
        return status == 429 or status >= 500
    # A request that never got an answer is safe to repeat with the same key.
    return isinstance(err, httpx.TransportError)


async def _retry_ai_done(core: Any, job: dict[str, Any], user_id: str,
                         body: dict[str, Any], key: str) -> None:
    try:
        await core.call(
            "POST", "/api/v1/internal/notifications/ai-done",
            user_id=user_id, json=body, idempotency_key=key)
    except Exception as err:
        logger.warning("ai-done notify retry failed: %s", type(err).__name__, extra={"job_id": str(job.get("id"))})


async def notify_turn_done(core: CoreClient | None, job: dict[str, Any], result: object, outcome: str | None = None) -> None:
    outcome = outcome or _outcome(result)
    if core is None or outcome is None or job.get("type") not in _TURN:
        return
    conversation_id = job.get("conversation_id")
    if not conversation_id:
        return
    user_id = str(job["user_id"])
    body = {
        "userId": user_id,
        "conversationId": str(conversation_id),
        "jobId": str(job["id"]),
        **({} if outcome == "done" else {"outcome": outcome}),
    }
    key = idempotency_key(str(job["id"]), f"ai-done:{outcome}")
    try:
        await core.call(
            "POST", "/api/v1/internal/notifications/ai-done",
            user_id=user_id, json=body, idempotency_key=key)
    except Exception as err:
        if not _notify_retryable(err):
            logger.warning("ai-done notify failed: %s", type(err).__name__)
            return
        logger.warning("ai-done notify failed, retrying once: %s", type(err).__name__,
                       extra={"job_id": str(job.get("id"))})
        task = spawn(_retry_ai_done(core, job, user_id, body, key),
                     name="worker.retry_ai_done")
        _notify_retries.add(task)
        task.add_done_callback(_notify_retries.discard)


async def _retry_doc_done(core: Any, job: dict[str, Any], body: dict[str, Any], key: str) -> None:
    try:
        await core.call(
            "POST", "/api/v1/internal/notifications/doc-done",
            user_id=str(job["user_id"]), json=body, idempotency_key=key)
    except Exception as err:
        logger.warning("doc-done notify retry failed: %s", type(err).__name__, extra={"job_id": str(job.get("id"))})


async def notify_doc_done(
    core: Any, job: dict[str, Any], result: dict[str, Any], now: datetime
) -> None:
    """O-107: ask core to push the notification row the completion transaction wrote."""
    if core is None or job.get("type") not in BACKGROUND_TYPES:
        return
    _, payload = doc_done_payload(job, result, now)
    body = {
        "userId": payload["userId"],
        "jobId": str(job["id"]),
        "notificationId": payload["notificationId"],
        "title": payload["title"],
        "body": payload["body"],
        "target": payload["target"],
        "createdAt": payload["createdAt"],
    }
    key = idempotency_key(str(job["id"]), "doc-done")
    try:
        await core.call(
            "POST", "/api/v1/internal/notifications/doc-done",
            user_id=str(job["user_id"]), json=body, idempotency_key=key)
    except Exception as err:
        if not _notify_retryable(err):
            logger.warning("doc-done notify failed: %s", type(err).__name__)
            return
        task = spawn(_retry_doc_done(core, job, body, key),
                     name="worker.retry_doc_done")
        _notify_retries.add(task)
        task.add_done_callback(_notify_retries.discard)
