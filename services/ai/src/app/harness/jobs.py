from __future__ import annotations

import asyncio
import contextlib
import logging
from contextlib import aclosing
from time import monotonic
from typing import Final, NoReturn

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

_CANCEL_CHECK_SECONDS: Final = 1.0
# Tokens are stored as one chat_events row per batch, not per model chunk.
_TOKEN_FLUSH_SECONDS: Final = 0.1
_TOKEN_FLUSH_CHARS: Final = 200

logger = logging.getLogger(__name__)


class BackgroundRetry(Exception):
    """A run nobody asked for failed for a passing reason: the worker runs it again, unannounced."""


async def run_queue_turn(svc, ctx, cancelled) -> dict:
    from app.domain.employer_chat import turn_from_payload
    from app.domain.services.conversation import _live_event, done_payload, store_failed_reply
    from app.harness.model_call import StreamStalled
    from app.queue.worker import JobCancelled, JobFailed

    job = ctx.job
    config = getattr(getattr(svc, "ai", None), "config", None)
    if key := getattr(config, "managed_ai_key", ""):
        model_http.warm_soon(AiPermit(svc.db.q, job["user_id"]), key, config.ai_base_url)
    payload = dict(job.get("payload") or {})
    source = svc.graph
    final = (
        int(job.get("max_attempts") or 1) > 1
        and int(job.get("attempts") or 0) + 1 >= int(job.get("max_attempts") or 1)
    )
    state = {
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
    # A card tap copies the origin of the run that showed the card, but the user is waiting for it.
    unasked = (payload.get("origin") or "user_turn") != "user_turn" and not payload.get("resume")
    result: dict = {}
    pending: list[str] = []
    pending_chars = 0
    pending_at = 0.0
    streamed = False
    # What the person has read so far; a reply the provider cuts off is stored with it.
    read: list[str] = []

    english = resolve_lang(str(payload.get("text") or ""), payload.get("lang")) == "en"
    # Goes once before this run's first text, if the person already read part of an older answer.
    # `attempts` cannot tell: a worker stopped by a deploy hands the job back without counting one.
    restart = ""
    if job.get("ran_before") and not unasked and await svc.db.q().fetchval(
            "SELECT 1 FROM chat_events WHERE job_id = $1 AND type = 'token' LIMIT 1", job["id"]):
        said = english_text(RESTART_REPLY) if english else RESTART_REPLY
        restart = f"\n\n{said}\n\n"

    writing = asyncio.Lock()

    async def say(text: str) -> None:
        nonlocal restart
        async with writing:
            before, restart = restart, ""
            await ctx.emit("token", {"text": before + text})
        mark("first_word")
        log_first_word(job)

    async def flush() -> None:
        nonlocal pending, pending_chars, streamed
        if pending:
            text = "".join(pending)
            pending, pending_chars = [], 0
            streamed = True
            read.append(text)
            await say(text)

    async def fallback(text: str) -> str | None:
        """Flush the turn's own tokens; if it said nothing, stream the fallback reply instead and return it."""
        await flush()
        if streamed:
            return None
        await say(text)
        return text

    async def end_failed(err: DomainError) -> NoReturn:
        error = {"code": err.code, "message": err.message, "details": err.details}
        if unasked:
            # Nobody asked, so nobody is told: one quiet retry, then only the job row and this log.
            first = int(job.get("attempts") or 0) == 0
            retry = (first and not streamed and (err.status >= 500 or err.status == 429)
                     and err.code != NOT_CONFIGURED and not provider_error_should_not_retry(err))
            logger.warning("turn.background_failed", extra={
                "job_id": str(job["id"]), "code": err.code, "retry": retry})
            if retry:
                raise BackgroundRetry(err.code) from None
            raise JobFailed(error) from None
        said = FAILED_REPLY
        refused = (err.details or {}).get("cause") == CREDIT
        if refused:
            # The provider's own words never reach the user.
            said = UNAVAILABLE_REPLY if getattr(err, "charged", True) else UNAVAILABLE_REPLY + NOT_CHARGED
        if english:
            said = english_text(said)
        if refused:
            error["message"] = said
        await flush()
        # A provider failure names its cause; any other error after some text has its own words already.
        cut = streamed and (err.details or {}).get("cause") in PROVIDER_CAUSES
        if cut:
            said = english_text(CUT_REPLY) if english else CUT_REPLY
            error.update(code=TURN_INTERRUPTED, message=said)
            pending.append("\n\n" + said)
            await flush()
            fresh = "".join(read)
        else:
            fresh = await fallback(said)
        await emit("error", {"error": error})
        if fresh:
            await store_failed_reply(svc, job, fresh)
        raise JobFailed(error) from None

    async def emit(kind: str, body: dict) -> None:
        await flush()
        async with writing:
            await ctx.emit(kind, body)

    # Flushes a batch whose model went quiet, so a pause, a cancel or a crash keeps what streamed.
    async def tick() -> None:
        while True:
            await asyncio.sleep(_TOKEN_FLUSH_SECONDS)
            if pending and monotonic() - pending_at >= _TOKEN_FLUSH_SECONDS:
                await flush()

    checked_at = -_CANCEL_CHECK_SECONDS
    stream = source.astream(
        state, config={"configurable": {"thread_id": str(job["conversation_id"])}},
        stream_mode=["custom", "values"])
    ticker = spawn(tick(), name="jobs.token_flush")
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
                    if "token" in chunk:
                        if not pending:
                            pending_at = monotonic()
                        pending.append(chunk["token"])
                        pending_chars += len(chunk["token"])
                        # The first piece does not wait for a batch: the person sees it at once.
                        if (not streamed and pending_chars
                                or pending_chars >= _TOKEN_FLUSH_CHARS
                                or monotonic() - pending_at >= _TOKEN_FLUSH_SECONDS):
                            await flush()
                    elif (live := _live_event(chunk, job["id"])) is not None:
                        await emit(*live)
                elif final:
                    done = done_payload(chunk)
                    result = {"operationId": str(done["operation"].get("id") or "")}
                    await emit("done", done)
        await flush()
    except DomainError as err:
        await end_failed(err)
    except JobCancelled:
        raise
    except StreamStalled:
        # The second silence: the person is told now; a queue retry would only be silent for longer.
        ai = state.get("ai") or {}
        await end_failed(provider_failure(
            TimeoutError(), str(ai.get("provider") or "OPENAI"), str(ai.get("model") or "unknown")))
    except Exception as err:
        await flush()
        if isinstance(err, ProviderHttpError):
            ai = state.get("ai") or {}
            await end_failed(provider_failure(
                err, str(ai.get("provider") or "OPENAI"), str(ai.get("model") or "unknown")))
        raise
    finally:
        # Waits out a batch the ticker is writing, so cancelling it never drops that batch.
        try:
            async with writing:
                ticker.cancel()
        finally:
            ticker.cancel()
        with contextlib.suppress(asyncio.CancelledError):  # cancelled just above
            await ticker
        log_first_word(job)
    return result
