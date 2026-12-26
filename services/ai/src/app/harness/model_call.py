"""The call of the model with its time limits, refusals, continuing and last sentence."""
from __future__ import annotations

import asyncio
import contextlib
import unicodedata
from typing import Any

from langchain_core.messages import AIMessage, SystemMessage

from app.domain.access_mode import AccessMode
from app.framework.log_event import MODEL_REFUSED, STREAM_STALLED, log_event
from app.framework.models import _content
from app.harness.answer_text import AnswerPart
from app.harness.tool_events import _tool_chunk
from app.harness.tools import emit
from app.harness.turn_notes import (
    _MARKUP,
    _SENTENCE_END,
    _TEXT_CONFIRM,
    CONTINUATION_NOTE,
    LENGTH_NOTICE,
    REFUSAL_NOTICE,
    STALL_NOTICE,
)

FIRST_CHUNK_TIMEOUT_S = 60.0
CHUNK_IDLE_TIMEOUT_S = 45.0


class StreamStalled(RuntimeError):
    """emitted: the text of this call that the user has already seen."""

    def __init__(self, phase: str, *, attempt: int, emitted: str):
        super().__init__(f"stream stalled during {phase} (attempt {attempt})")
        self.phase = phase
        self.attempt = attempt
        self.emitted = emitted


def _finish_reason(message: Any) -> str:
    meta = getattr(message, "response_metadata", None) or {}
    return str(meta.get("finish_reason") or "").strip().lower()


def _refused_reply(text: str, *, user_id: str, conversation_id: str, job_id: str) -> AIMessage:
    emit({"type": "notice", "text": REFUSAL_NOTICE})
    log_event(
        MODEL_REFUSED,
        user_id=user_id,
        conversation_id=conversation_id,
        job_id=job_id,
        reason="content_filter",
    )
    return AIMessage(content=f"{text}\n\n{REFUSAL_NOTICE}" if text else REFUSAL_NOTICE)


async def _complete(chat: Any, messages: Any, *, text_only: bool = False, quiet: bool = False,
                    user_id: str = "", conversation_id: str = "",
                    first_chunk_timeout: float | None = None,
                    idle_chunk_timeout: float | None = None) -> Any:
    job_id = str(getattr(chat, "job_id", "") or "")
    first_limit = FIRST_CHUNK_TIMEOUT_S if first_chunk_timeout is None else first_chunk_timeout
    idle_limit = CHUNK_IDLE_TIMEOUT_S if idle_chunk_timeout is None else idle_chunk_timeout
    streams = getattr(chat, "astream", None) is not None
    live = streams and not text_only and not quiet

    async def run_once(source: Any, run_messages: Any, *, attempt: int, before: str, last: bool) -> tuple[Any, str, str]:
        """One call; returns its reply, its finish reason and the text it adds after `before`."""
        part = AnswerPart(before, sentences=last)
        if not streams:
            reply = await source.ainvoke(run_messages)
            finish = _finish_reason(reply)
            part.feed(_content(reply))
            part.finish(cut=last and finish == "length")
            return reply, finish, part.text

        def show(piece: str) -> None:
            if live and piece:
                emit({"token": piece})

        reply = None
        finish = ""
        saw_tool = False
        received = False
        iterator = source.astream(run_messages).__aiter__()
        while True:
            limit = idle_limit if received else first_limit
            try:
                chunk = await asyncio.wait_for(iterator.__anext__(), timeout=limit)
            except StopAsyncIteration:
                break
            except TimeoutError:
                aclose = getattr(iterator, "aclose", None)
                if aclose is not None:
                    with contextlib.suppress(Exception):  # the stalled stream is given up anyway
                        await aclose()
                phase = "mid_stream" if received else "first_chunk"
                shown = part.text if live else ""
                log_event(
                    STREAM_STALLED,
                    user_id=user_id,
                    conversation_id=conversation_id,
                    job_id=job_id,
                    phase=phase,
                    attempt=attempt,
                    emitted_chars=len(before) + len(shown),
                )
                raise StreamStalled(phase, attempt=attempt, emitted=shown) from None
            received = True
            finish = _finish_reason(chunk) or finish
            if not saw_tool and _tool_chunk(chunk):
                show(part.finish())
                saw_tool = True
            piece = part.feed(_content(chunk))
            if not saw_tool:
                show(piece)
            reply = chunk if reply is None else reply + chunk
        rest = part.finish(cut=last and finish == "length")
        if not saw_tool:
            show(rest)
        return reply, finish, part.text

    async def run(source: Any, run_messages: Any, *, before: str = "", last: bool = False) -> tuple[Any, str, str]:
        try:
            return await run_once(source, run_messages, attempt=1, before=before, last=last)
        except StreamStalled as first:
            shown = first.emitted
        again = _continued(run_messages, shown)
        try:
            reply, finish, text = await run_once(
                _continuing(source) if shown else source, again, attempt=2, before=before + shown, last=last)
        except StreamStalled:
            emit({"type": "notice", "text": STALL_NOTICE})
            raise
        if not shown:
            return reply, finish, text
        calls = getattr(reply, "tool_calls", None) or []
        return AIMessage(content=shown + text, tool_calls=calls), finish, shown + text

    reply, finish, _text = await run(chat, messages)
    dropped = False
    if text_only and reply is not None:
        # The cap asks for text only; a tool call here is thrown away, so a blank answer can follow.
        dropped = bool(getattr(reply, "tool_calls", None))
        reply = AIMessage(content=_content(reply))
    one_shot = not streams or text_only
    if (
        not quiet
        and one_shot
        and reply is not None
        and not getattr(reply, "tool_calls", None)
        and _content(reply)
    ):
        emit({"token": _content(reply)})
    if reply is None:
        return reply
    if finish == "content_filter":
        return _refused_reply(
            _content(reply), user_id=user_id, conversation_id=conversation_id, job_id=job_id)
    if finish == "length" and not getattr(reply, "tool_calls", None):
        first = _content(reply)
        extra, extra_finish, extra_text = await run(
            _continuing(chat), _continued(messages, first), before=first, last=True)
        if not quiet and one_shot and not getattr(extra, "tool_calls", None) and extra_text:
            emit({"token": extra_text})
        combined = first + extra_text
        if extra_finish == "content_filter":
            return _refused_reply(
                combined, user_id=user_id, conversation_id=conversation_id, job_id=job_id)
        if extra_finish == "length":
            emit({"type": "notice", "text": LENGTH_NOTICE})
            return AIMessage(
                content=f"{combined}\n\n{LENGTH_NOTICE}" if combined else LENGTH_NOTICE)
        if extra is not None and getattr(extra, "tool_calls", None):
            return AIMessage(content=combined, tool_calls=extra.tool_calls)
        return AIMessage(content=combined)
    meta = dict(getattr(reply, "response_metadata", None) or {})
    meta["finish_reason"] = finish
    meta["dropped_tool_call"] = dropped
    reply.response_metadata = meta
    return reply


def _continued(messages: Any, said: str) -> list[Any]:
    """The request that goes on after `said`. Without visible text it is the same request again: a provider can
    refuse an empty assistant message."""
    if not said.strip():
        return [*messages]
    return [*messages, AIMessage(content=said), SystemMessage(content=CONTINUATION_NOTE)]


def _continuing(chat: Any) -> Any:
    """The same model with the least thinking: going on needs none, and thinking takes room from the text."""
    make = getattr(chat, "continuing", None)
    return chat if make is None else make()


def _asks_in_text(state: dict[str, Any], reply: Any) -> bool:
    if reply is None or getattr(reply, "tool_calls", None):
        return False
    if (state.get("access_mode") or AccessMode.AUTO) != AccessMode.ALWAYS_ASK.value:
        return False
    return bool(_TEXT_CONFIRM.search(_final_sentence(_content(reply))))


def _final_sentence(text: str) -> str:
    """The last sentence of a reply, without markdown and emoji or symbols, so "**넣을까요?** 🙂" ends in the
    question. Only the final one counts: "넣을까요? 넣었어요." already did the work."""
    plain = _MARKUP.sub("", text)
    for part in reversed(_SENTENCE_END.split(plain)):
        kept = "".join(
            ch for ch in part
            if ch == " " or not (unicodedata.category(ch).startswith(("S", "C")) or ch in "\ufe0e\ufe0f"))
        kept = kept.strip()
        if kept:
            return kept
    return ""
