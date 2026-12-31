from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from time import monotonic
from typing import Any, ClassVar, Final, NoReturn, cast

from app.domain.errors import (
    CUT_REPLY,
    FAILED_REPLY,
    NOT_CHARGED,
    NOT_CONFIGURED,
    RESTART_REPLY,
    TURN_INTERRUPTED,
    UNAVAILABLE_REPLY,
    DomainError,
)
from app.domain.ui_text import english_text
from app.framework import model_http
from app.framework.permit import AiPermit
from app.framework.provider_failure import (
    CREDIT,
    PROVIDER_CAUSES,
    ProviderHttpError,
    provider_error_should_not_retry,
    provider_failure,
)
from app.framework.tasks import spawn
from app.framework.turn_times import log_first_word, mark
from app.harness.reply_lang import resolve_lang
from app.queue.job_report import report_job

_CANCEL_CHECK_SECONDS: Final = 1.0
# Tokens are stored as one chat_events row per batch, not per model chunk.
_TOKEN_FLUSH_SECONDS: Final = 0.1
# From this many answers in one process, their text is stored half as often.
_BUSY_FLUSH_SECONDS: Final = 0.2
_BUSY_TURNS: Final = 30
_TOKEN_FLUSH_CHARS: Final = 200

logger = logging.getLogger(__name__)


class BackgroundRetry(Exception):
    """A run nobody asked for failed for a passing reason: the worker runs it again, unannounced."""


def _turn_state(job: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    """The graph's input for one queued turn."""
    from app.domain.employer_chat import turn_from_payload

    final = (
        int(job.get("max_attempts") or 1) > 1
        and int(job.get("attempts") or 0) + 1 >= int(job.get("max_attempts") or 1)
    )
    return {
        "user_id": job["user_id"],
        "conversation_id": job["conversation_id"],
        "text": payload.get("text") or "",
        "lang": payload.get("lang"),
        "system_note": bool(payload.get("system_note")),
        "context": payload.get("context") or {},
        "ai": payload.get("ai"),
        "access_mode": payload.get("access_mode") or payload.get("accessMode") or "AUTO",
        "job_id": str(job["id"]),
        "final_attempt": final,
        **turn_from_payload(payload),
        **({"resume": payload["resume"]} if payload.get("resume") else {}),
        # A routine, check or briefing must not run with the rights and the replies of a user turn.
        **({"origin": payload["origin"]} if payload.get("origin") else {}),
    }


def _flush_seconds() -> float:
    pace = _BUSY_FLUSH_SECONDS if _ReplyTokens.open > _BUSY_TURNS else _TOKEN_FLUSH_SECONDS
    return max(pace, _TOKEN_FLUSH_SECONDS)


class _ReplyTokens:
    """The turn's text on its way to chat_events: batched, in order, kept for a cut reply."""

    open: ClassVar[int] = 0

    def __init__(self, ctx: Any, job: dict[str, Any], restart: str) -> None:
        self.ctx = ctx
        self.job = job
        self.restart = restart
        self.pending: list[str] = []
        self.pending_chars = 0
        self.pending_at = 0.0
        self.flushed_at = 0.0
        self.streamed = False
        # What the person has read so far; a reply the provider cuts off is stored with it.
        self.read: list[str] = []
        self.writing = asyncio.Lock()
        self.behind: list[asyncio.Task[None]] = []

    async def add(self, token: str) -> None:
        if not self.pending:
            self.pending_at = monotonic()
        self.pending.append(token)
        self.pending_chars += len(token)
        # The first piece does not wait for a batch: the person sees it at once.
        # A later piece waits from the last row, so two pieces one pace apart are two rows.
        due = self.flushed_at > 0 and monotonic() - self.flushed_at >= _flush_seconds()
        if ((not self.streamed and self.pending_chars)
                or self.pending_chars >= _TOKEN_FLUSH_CHARS
                or due):
            await self.flush()

    async def say(self, text: str) -> None:
        async with self.writing:
            self._raise_behind()
            before, self.restart = self.restart, ""
            await self.ctx.emit("token", {"text": before + text})
        mark("first_word")
        log_first_word(self.job)

    async def flush(self) -> None:
        if self.pending:
            text = "".join(self.pending)
            self.pending, self.pending_chars = [], 0
            self.streamed = True
            self.flushed_at = monotonic()
            self.read.append(text)
            await self.say(text)

    async def fallback(self, text: str) -> str | None:
        """Flush the turn's own tokens; if it said nothing, stream the fallback reply instead and return it."""
        await self.flush()
        if self.streamed:
            return None
        await self.say(text)
        return text

    async def emit(self, kind: str, body: dict[str, Any]) -> None:
        await self.flush()
        async with self.writing:
            self._raise_behind()
            await self.ctx.emit(kind, body)

    async def status(self, body: dict[str, Any]) -> None:
        await self.flush()

        async def write() -> None:
            async with self.writing:
                await self.ctx.emit("status", body)

        # asyncio.Lock serves in the order of asking.
        self.behind.append(spawn(write(), name="jobs.status"))
        await asyncio.sleep(0)

    def _raise_behind(self) -> None:
        finished = [task for task in self.behind if task.done()]
        self.behind = [task for task in self.behind if not task.done()]
        error: BaseException | None = None
        for task in finished:
            try:
                task.result()
            except Exception as found:
                error = error or found
        if error is not None:
            raise error

    def _read_behind(self) -> None:
        for task in self.behind:
            if task.done() and not task.cancelled():
                task.exception()

    # Flushes a batch whose model went quiet, so a pause, a cancel or a crash keeps what streamed.
    async def tick(self) -> None:
        _ReplyTokens.open += 1
        try:
            while True:
                seconds = _flush_seconds()
                await asyncio.sleep(seconds)
                if self.pending and monotonic() - self.pending_at >= seconds:
                    await self.flush()
        finally:
            _ReplyTokens.open -= 1


async def _end_failed(
    svc: Any, job: dict[str, Any], reply: _ReplyTokens, err: DomainError, *,
    english: bool, unasked: bool,
) -> NoReturn:
    """Tell the person the turn failed, keep what they read, and fail the job."""
    from app.domain.services.conversation import store_failed_reply
    from app.queue.worker import JobFailed

    error = {"code": err.code, "message": err.message, "details": err.details}
    if unasked:
        # Nobody asked, so nobody is told: one quiet retry, then only the job row and this log.
        first = int(job.get("attempts") or 0) == 0
        retry = (first and not reply.streamed and (err.status >= 500 or err.status == 429)
                 and err.code != NOT_CONFIGURED and not provider_error_should_not_retry(err))
        logger.warning("turn.background_failed", extra={
            "job_id": str(job["id"]), "code": err.code, "retry": retry})
        if retry:
            raise BackgroundRetry(err.code) from None
        report_job(logger, job, err)
        raise JobFailed(error) from None
    report_job(logger, job, err)
    said = FAILED_REPLY
    refused = (err.details or {}).get("cause") == CREDIT
    if refused:
        # The provider's own words never reach the user.
        said = UNAVAILABLE_REPLY if getattr(err, "charged", True) else UNAVAILABLE_REPLY + NOT_CHARGED
    if english:
        said = english_text(said)
    if refused:
        error["message"] = said
    await reply.flush()
    # A provider failure names its cause; any other error after some text has its own words already.
    cut = reply.streamed and (err.details or {}).get("cause") in PROVIDER_CAUSES
    fresh: str | None
    if cut:
        said = english_text(CUT_REPLY) if english else CUT_REPLY
        error.update(code=TURN_INTERRUPTED, message=said)
        reply.pending.append("\n\n" + said)
        await reply.flush()
        fresh = "".join(reply.read)
    else:
        fresh = await reply.fallback(said)
    await reply.emit("error", {"error": error})
    if fresh:
        await store_failed_reply(svc, job, fresh)
    raise JobFailed(error) from None


async def run_queue_turn(svc: Any, ctx: Any, cancelled: Callable[[Any], Awaitable[bool]]) -> dict[str, Any]:
    from app.domain.services.conversation import _live_event, done_payload
    from app.harness.model_call import StreamStalled
    from app.queue.worker import JobCancelled

    job = ctx.job
    config = getattr(getattr(svc, "ai", None), "config", None)
    if key := getattr(config, "managed_ai_key", ""):
        model_http.warm_soon(AiPermit(svc.db.q, job["user_id"]), key, cast("Any", config).ai_base_url)
    payload = dict(job.get("payload") or {})
    source = svc.graph
    state = _turn_state(job, payload)
    # A card tap copies the origin of the run that showed the card, but the user is waiting for it.
    unasked = (payload.get("origin") or "user_turn") != "user_turn" and not payload.get("resume")
    result: dict[str, Any] = {}

    english = resolve_lang(str(payload.get("text") or ""), payload.get("lang")) == "en"
    # Goes once before this run's first text, if the person already read part of an older answer.
    # `attempts` cannot tell: a worker stopped by a deploy hands the job back without counting one.
    restart = ""
    if job.get("ran_before") and not unasked and await svc.db.q().fetchval(
            "SELECT 1 FROM chat_events WHERE job_id = $1 AND type = 'token' LIMIT 1", job["id"]):
        said = english_text(RESTART_REPLY) if english else RESTART_REPLY
        restart = f"\n\n{said}\n\n"

    reply = _ReplyTokens(ctx, job, restart)
    checked_at = monotonic()
    stream = source.astream(
        state, config={"configurable": {"thread_id": str(job["conversation_id"])}},
        stream_mode=["custom", "values"])
    ticker = spawn(reply.tick(), name="jobs.token_flush")
    try:
        # aclosing: close the graph stream here, in this Context, so its contextvar resets succeed.
        async with aclosing(stream):
            async for mode, chunk in stream:
                final = mode == "values" and isinstance(chunk, dict) and bool(chunk.get("operation"))
                ending = final or (isinstance(chunk, dict) and (
                    chunk.get("type") == "done" or bool(chunk.get("fallback"))))
                # One cancelled() query per second instead of per token, and always before done.
                if ending or monotonic() - checked_at >= _CANCEL_CHECK_SECONDS:
                    checked_at = monotonic()
                    # The cancel itself wrote the cancelled event: the trigger on the status (0055).
                    if await cancelled(job["id"]):
                        raise JobCancelled()
                if mode == "custom" and isinstance(chunk, dict):
                    if chunk.get("type") == "done" and chunk.get("awaiting"):
                        result["awaiting"] = chunk["awaiting"]
                    if chunk.get("type") == "done" and chunk.get("cause"):
                        result["cause"] = chunk["cause"]
                    if (chunk.get("type") == "done" and not chunk.get("awaiting") and unasked
                            and str(payload.get("origin") or "") == "routine"):
                        # core closes the check, and tells nobody.
                        result["silent"] = True
                    if "token" in chunk:
                        await reply.add(chunk["token"])
                    elif (live := _live_event(chunk, job["id"])) is not None:
                        kind, body = live
                        if kind == "status":
                            await reply.status(body)
                        else:
                            await reply.emit(kind, body)
                elif final:
                    done = done_payload(chunk)
                    result = {"operationId": str(done["operation"].get("id") or "")}
                    await reply.emit("done", done)
        await reply.flush()
        async with reply.writing:
            reply._raise_behind()
    except DomainError as err:
        await _end_failed(svc, job, reply, err, english=english, unasked=unasked)
    except JobCancelled:
        raise
    except StreamStalled:
        # The second silence: the person is told now; a queue retry would only be silent for longer.
        ai = state.get("ai") or {}
        failure = provider_failure(
            TimeoutError(), str(ai.get("provider") or "OPENAI"), str(ai.get("model") or "unknown"))
        await _end_failed(svc, job, reply, failure, english=english, unasked=unasked)
    except Exception as err:
        await reply.flush()
        if isinstance(err, ProviderHttpError):
            ai = state.get("ai") or {}
            failure = provider_failure(
                err, str(ai.get("provider") or "OPENAI"), str(ai.get("model") or "unknown"))
            await _end_failed(svc, job, reply, failure, english=english, unasked=unasked)
        raise
    finally:
        # Waits out a batch the ticker is writing, so cancelling it never drops that batch.
        try:
            async with reply.writing:
                ticker.cancel()
                reply._read_behind()
        finally:
            ticker.cancel()
        with contextlib.suppress(asyncio.CancelledError):  # cancelled just above
            await ticker
        pending = [task for task in reply.behind if not task.done()]
        if pending:
            await asyncio.wait(pending)
        reply._read_behind()
        log_first_word(job)
    return result
