"""One chat turn, in steps."""
from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, NamedTuple

from langchain_core.messages import (
    AIMessage,
    SystemMessage,
)
from langgraph.errors import GraphRecursionError
from langgraph.types import Command

from app.domain import entities as ent
from app.domain.a2ui import CARD_KINDS
from app.domain.errors import EMPTY_REPLY, FAILED_REPLY, INTERNAL, PROVIDER_ERROR, DomainError
from app.domain.quick_starts import quick_start_seed
from app.domain.ui_text import english_text
from app.framework.models import _content
from app.framework.tasks import MEMORY_SAVE, side_by_side, spawn
from app.framework.turn_times import mark
from app.framework.untrusted import strip_exfil
from app.harness.graph import RECURSION_LIMIT
from app.harness.personal.code_session import (
    code_build_card_request,
    code_session_request,
)
from app.harness.personal.connections import unconnected
from app.harness.personal.memory_consent import switch_state
from app.harness.personal.prompt import made_for_note
from app.harness.personal.resume.flow import DECISION_GATES
from app.harness.personal.resume.posting_input import (
    _pasted_material,
    _remember_pasted_posting,
    merge_inputs,
)
from app.harness.personal.resume.profile_document import resolve_uploaded_source
from app.harness.personal.resume.subject import (
    resume_request,
    saved_for_turn,
    turn_links,
    turn_posting,
)
from app.harness.personal.resume.turn_intent import (
    about_flow,
    obvious_flow_reply,
)
from app.harness.personal.terms import terms_apply
from app.harness.personal.upcoming import upcoming_context
from app.harness.quick_start_resume import quick_start_resume
from app.harness.reply_lang import turn_lang
from app.harness.runtime_cards import (
    _CLOSED,
    RESULT_UNKNOWN,
    _already_ran,
    _answer_gate,
    _answers_gate,
    _card_prompt,
    _card_tap,
    _close_card,
    _close_code_cards,
    _gate_answer,
    _is_pending,
    _open_card_note,
    _pending,
    _reject_waiting,
    _rejections,
    _stale_answers,
    _supersede_choices,
    _without_flow,
)
from app.harness.runtime_save import (
    _persist_user_text,
    _remember_turn,
    _save_resume_state,
)
from app.harness.runtime_state import (
    _evidence_text,
    _resume_state,
    _saved_resume,
    _state,
)
from app.harness.sources import listed
from app.harness.status import current_run, waiting_event
from app.harness.turn import drop_flow_notes, turn_model
from app.harness.write_gate import _seen_text
from app.jsonutil import to_jsonable

if TYPE_CHECKING:
    from app.db import DB
    from app.harness.runtime import HarnessRuntime
    from app.harness.tools import HarnessSpec

_TEXT_GATES = ("RESUME_GATE", "EMPLOYER_GATE")
# The save runs after the answer, so this holds no one up; after this long it is given up.
_INPUT_KEYS = ("pages", "attachments", "documentId", "postingId", "github", "links")


def _final_text(values: dict[str, Any]) -> str:
    for message in reversed(values.get("messages") or []):
        if isinstance(message, AIMessage):
            return _content(message)
    return ""


def _flow_reply(snapshot: Any) -> tuple[str, str]:
    for task in getattr(snapshot, "tasks", ()) or ():
        values = getattr(getattr(task, "state", None), "values", None) or {}
        if not values.get("reply") and isinstance(values.get("flow"), dict):
            values = values["flow"]  # an employer flow keeps its reply in the flow dict
        reply = values.get("reply") or ""
        if isinstance(reply, str) and reply:
            return reply, str(values.get("reply_job") or "")
    return "", ""


class Reading(NamedTuple):
    """What the message of a turn is, next to the card or the flow that is open."""
    code_request: bool
    other: bool  # about something else than the open card
    open_card: str
    closing: bool  # the waiting card and its flow end here


@dataclass
class Sent:
    """What the graph run has shown so far."""
    done: dict[str, Any] | None = None
    card: bool = False
    token: bool = False


async def _read_message(
    db: DB, spec: HarnessSpec, payload: dict[str, Any], waiting: Any, snapshot: Any, resume: dict[str, Any], text: str
) -> Reading:
    code_request = (spec.id == "personal" and bool(text.strip()) and not payload.get("system_note")
                    and code_session_request(text))
    # read_failed waits for text with no card (no approval_id): its text is the posting.
    resume_card = (
        waiting is not None and waiting.get("kind") == "RESUME_GATE"
        and bool(waiting.get("approval_id"))
    )
    flowing_now = _saved_resume((snapshot.values or {}).get("resume")).get("status") == "active"
    other = False
    open_card = ""
    if (spec.id == "personal" and text.strip() and not code_request
            and not _already_ran(snapshot, payload.get("job_id"))
            and (resume_card or (waiting is None and flowing_now))):
        title, labels = await _card_prompt(db, waiting)
        if not obvious_flow_reply(text, [*labels, *map(english_text, labels)]):
            about = await about_flow(turn_model.get(), title, labels, text)
            other = about is not True
            if about is None:
                open_card = _open_card_note(title, labels)
    # A new message while a decision card waits closes the card; it is not an answer to it.
    # A message about something else closes a resume card the same way.
    closing = other or (
        waiting is not None and waiting.get("gate") in DECISION_GATES and bool(text.strip())
        and not resume.get("approvalId") and not _answers_gate(text)
        and not _already_ran(snapshot, payload.get("job_id"))
    )
    return Reading(code_request, other, open_card, closing)


async def _account_reads(runtime: HarnessRuntime, payload: dict[str, Any], conversation: dict[str, Any], state: dict[str, Any]) -> None:
    asked = (state["messages"]
             and str(state.get("origin") or "user_turn") == "user_turn")
    (state["unconnected"], state["memory_on"], state["terms_new"],
     upcoming) = await side_by_side(
        unconnected(runtime.svc.db, payload.get("user_id")),
        switch_state(runtime.svc.db, payload.get("user_id")),
        terms_apply(runtime.svc.db, payload.get("user_id")),
        upcoming_context(
            runtime.svc.db,
            payload.get("user_id"),
            payload.get("conversation_id"),
            conversation,
        ) if asked else asyncio.sleep(0),
    )
    mark("account_reads")
    if (run := current_run.get()) is not None:
        run.memory_on = state["memory_on"]
    if upcoming:
        state["messages"] = [
            state["messages"][0],
            SystemMessage(content=upcoming),
            *state["messages"][1:],
        ]


async def _leave_waiting(
    db: DB, spec: HarnessSpec, payload: dict[str, Any], conversation: dict[str, Any], snapshot: Any, waiting: Any, closing: bool, state: dict[str, Any]
) -> tuple[dict[str, Any], Any]:
    """Cards the message passes by, rejects or closes; the conversation and thread as it goes on."""
    if waiting is not None:
        await _supersede_choices(db, payload["conversation_id"])
        await _reject_waiting(db, payload["conversation_id"])
    if closing:
        await _close_card(db, waiting.get("approval_id") if waiting is not None else None,
            payload["conversation_id"])
        # The closed flow takes its posting with it; "바로 지원해 줘" may be what closed it.
        flow = _saved_resume((snapshot.values or {}).get("resume"))
        if spec.id == "personal" and (made_for := made_for_note(flow)):
            state["messages"] = [*state["messages"], SystemMessage(content=made_for)]
        conversation = {**conversation, "resume_state": _CLOSED}
        snapshot = _without_flow(snapshot)
        state["resume"] = dict(_CLOSED)
    return conversation, snapshot


def _heal(spec: HarnessSpec, payload: dict[str, Any], conversation: dict[str, Any], snapshot: Any, waiting: Any, state: dict[str, Any]) -> None:
    # Heal calls a crashed turn left open too, or the provider rejects every later turn.
    crashed = None if waiting is not None else {"error": "TOOL_FAILED"}
    rerun = _already_ran(snapshot, payload.get("job_id"))
    state["messages"] = [*_rejections(
        snapshot.values, crashed,
        tiers={tool.name: tool.tier for tool in spec.tools},
        write_result=RESULT_UNKNOWN if rerun and crashed is not None else None,
    ), *(_stale_answers(snapshot, payload.get("job_id")) if rerun else []),
        *state["messages"]]
    if spec.start_flow is not None:
        start = spec.start_flow(payload, conversation)
        if start is not None:
            state["start_flow"] = start


async def _seed_flow(runtime: HarnessRuntime, payload: dict[str, Any], conversation: dict[str, Any], text: str, state: dict[str, Any]) -> None:
    """The context of a turn outside a flow, and the flow a saved state or a quick start opens."""
    saved = _saved_resume(conversation.get("resume_state"))
    context: Any = payload.get("context") if isinstance(payload.get("context"), dict) else {}
    evidence_ids = [str(item) for item in context.get("evidenceIds") or []]
    if evidence_ids:
        state["context"] = {
            **context,
            "evidenceText": await _evidence_text(
                runtime.svc.db, payload.get("user_id"), evidence_ids
            ),
        }
    else:
        state["context"] = context
    state["quick_start"] = None
    state["quick_start_done"] = False
    # Per-turn: the checkpoint keeps the last intent, which would restart an old
    # quick start.
    state["intent"] = None
    asked = not payload.get("intent") and resume_request(text, context)
    # A plain "이력서 만들어줘" with material is the posting quick start.
    intent = "match_posting" if asked else payload.get("intent")
    if saved.get("status") == "active":
        seeded = _resume_state(payload, conversation)
        incoming = await runtime._inputs(payload)
        seeded["inputs"] = merge_inputs(seeded.get("inputs") or {}, incoming)
        state["resume"] = seeded
    elif quick_start_resume(intent, saved) is not None:
        state["intent"] = intent
        posting = turn_posting(payload, conversation.get("bot"))
        incoming = await runtime._inputs(payload, posting)
        # A posting named by its link is this turn's posting too.
        kept = saved_for_turn(
            saved, posting or incoming.get("postingId"), turn_links(payload))
        dropped = kept is not saved and bool(saved.get("inputs"))
        if dropped:
            await drop_flow_notes(runtime.svc.db, payload["conversation_id"])
        base = dict(kept)
        if (isinstance(base.get("inputs"), dict)
                and "document_language" in base["inputs"]):
            base["inputs"] = {key: value for key, value in base["inputs"].items()
                              if key != "document_language"}
        if (any(incoming.get(key) for key in _INPUT_KEYS)
                or incoming.get("document_language")):
            base["inputs"] = merge_inputs(base.get("inputs") or {}, incoming)
        if asked:
            # Naming an uploaded resume, as the agent's attachment route does,
            # which a set intent skips.
            stamped = await resolve_uploaded_source(
                runtime.svc.db,
                {"user_id": payload.get("user_id"), "inputs": base.get("inputs") or {}},
            )
            if stamped:
                base["inputs"] = stamped["inputs"]
        if base or dropped:
            # Empty too when dropped: the checkpoint's old flow must not carry over.
            state["resume"] = base
    elif quick_start_seed(payload.get("intent"), text, context) is not None:
        state["intent"] = payload.get("intent")


async def _new_turn(
    runtime: HarnessRuntime, spec: HarnessSpec, payload: dict[str, Any], conversation: dict[str, Any], snapshot: Any, waiting: Any, text: str,
    reading: Reading, code_tap: str | None,
) -> dict[str, Any]:
    state = _state(payload, conversation)
    if spec.id == "personal":
        await _account_reads(runtime, payload, conversation, state)
    conversation, snapshot = await _leave_waiting(
        runtime.svc.db, spec, payload, conversation, snapshot, waiting, reading.closing, state)
    if reading.open_card:
        state["messages"] = [*state["messages"], SystemMessage(content=reading.open_card)]
    _heal(spec, payload, conversation, snapshot, waiting, state)
    flowing = _saved_resume((snapshot.values or {}).get("resume")).get("status") == "active"
    # Per-turn flag: set it false too, so a Code turn does not capture the next turn.
    state["code_request"] = reading.code_request
    state["plan_ask"] = reading.code_request and code_build_card_request(text)
    state["plan_write"] = False
    # A card tap is decided here, not by the model: the route opens Code from the plan.
    state["code_tap"] = code_tap
    if text.strip():
        await _close_code_cards(runtime.svc.db, payload["conversation_id"])
    if (spec.id == "personal" and flowing and waiting is None and text.strip()
            and not reading.code_request and not reading.other):
        # A message mid-flow with no gate open steers the flow instead of going unread.
        state["steer"] = text
        if _pasted_material("analyze", text):
            await _remember_pasted_posting(
                runtime.svc.db, str(payload.get("user_id") or ""),
                (snapshot.values or {}).get("resume"), text,
            )
    if spec.id == "personal" and not flowing:
        await _seed_flow(runtime, payload, conversation, text, state)
    return state


async def _run_graph(runtime: HarnessRuntime, graph: Any, state: Any, config: dict[str, Any] | None, stream_mode: Any, sent: Sent) -> AsyncIterator[Any]:
    """The graph's events, the done event held back for the end of the turn."""
    try:
        async for item in runtime._stream_graph(graph, state, config, stream_mode):
            if item[0] == "custom" and isinstance(item[1], dict):
                if "token" in item[1]:
                    sent.token = True
                if item[1].get("type") in CARD_KINDS:
                    sent.card = True
                if item[1].get("type") == "done":
                    sent.done = item[1]
                    continue
            yield item
    except GraphRecursionError:
        raise DomainError(500, INTERNAL, "tool loop hit its step limit") from None


async def _close_turn(
    runtime: HarnessRuntime, graph: Any, spec: HarnessSpec, payload: dict[str, Any], config: dict[str, Any] | None, ai: Any, turn: dict[str, Any], text: str, unasked: bool,
    sent: Sent,
) -> AsyncIterator[tuple[str, Any]]:
    """Saves what the run left, says when it left nothing, and ends with the card and done events."""
    after = await graph.aget_state(config, subgraphs=True)
    stored = _saved_resume((after.values or {}).get("resume"))
    if spec.id == "personal" and stored.get("status"):
        await _save_resume_state(runtime.svc.db, payload["conversation_id"], stored)
    # A routine check nobody asked for, with no card, is not a chat message. No cause, so it is still billed.
    if (unasked and str(payload.get("origin") or "") == "routine" and not sent.card
            and _final_text(after.values or {}).strip()):
        yield "custom", {"type": "done"}
        return
    operation, reply, seen, failed_said = await _store_reply(
        runtime, payload, after, ai, turn, sent)
    if failed_said is not None and unasked:
        # Nobody asked, so nobody is told: no text, no error, no push. The cause waives it.
        yield "custom", {"type": "done", "cause": EMPTY_REPLY}
        return
    if failed_said is not None:
        # Streamed before it is stored: the reader ends the turn here when the user stopped it.
        gap = "\n\n" if sent.token else ""
        yield "custom", {"token": gap + failed_said, "fallback": True}
        await runtime._persist(
            payload, failed_said, ai, turn,
            error=ent.OperationError(
                code=PROVIDER_ERROR, message=failed_said, retryable=True))
        raise DomainError(
            502, PROVIDER_ERROR, failed_said,
            {"cause": EMPTY_REPLY, "retryable": True})
    if text.strip() and operation is None:
        # The turn ended at a card or in a flow with no reply: keep the typed text anyway.
        await _persist_user_text(runtime.svc, payload)
    if spec.id == "personal" and operation is not None:
        # Not awaited: the answer's end does not wait for the embedding server.
        spawn(_remember_turn(runtime.svc.db, payload, strip_exfil(reply, seen)), name=MEMORY_SAVE)
    run = current_run.get()
    if (
        run is not None and run.offer
        and not (sent.done or {}).get("awaiting")
        # The app takes a tap only on the card the last waiting status names.
        and await _is_pending(runtime.svc.db, run.offer)
    ):
        status = waiting_event(run.offer, "answer")
        if status is not None:
            yield "custom", status
    found = listed()
    if sent.done is not None:
        extra = {"operation": to_jsonable(operation)} if operation is not None else {}
        if found:
            extra["sources"] = found
        yield "custom", {**sent.done, **extra}
    elif operation is not None:
        chunk = {"operation": operation}
        if found:
            chunk["sources"] = found
        yield "values", chunk


async def _store_reply(
    runtime: HarnessRuntime, payload: dict[str, Any], after: Any, ai: Any, turn: dict[str, Any], sent: Sent
) -> tuple[Any, str, str, str | None]:
    """(operation, reply, texts the model saw, what to say when there is no reply)."""
    operation = None
    seen = _seen_text(after.values or {})
    fallback = english_text(FAILED_REPLY) if turn_lang.get() == "en" else FAILED_REPLY
    failed_said = None
    if sent.done is not None:
        reply, reply_job = _flow_reply(after)
        if turn_lang.get() == "en":
            reply = english_text(reply)
        # Stopping at a card is a complete turn; only a silent, card-less stop is a failure.
        if (not strip_exfil(reply, seen).strip()
                and not (sent.done or {}).get("awaiting") and not sent.card):
            failed_said = fallback
        elif reply and reply_job == str(payload.get("job_id") or ""):
            operation = await runtime._persist(payload, strip_exfil(reply, seen), ai, turn)
    else:
        reply = _final_text(after.values)
        if turn_lang.get() == "en":
            reply = english_text(reply)
        if not strip_exfil(reply, seen).strip() and not sent.card:
            failed_said = fallback
        else:
            operation = await runtime._persist(payload, strip_exfil(reply, seen), ai, turn)
    return operation, reply, seen, failed_said


async def chat_turn(runtime: HarnessRuntime, graph: Any, payload: dict[str, Any], conversation: dict[str, Any], config: dict[str, Any] | None, stream_mode: Any, ai: Any, turn: dict[str, Any], spec: HarnessSpec) -> AsyncIterator[Any]:
    """One turn: find where the thread stands, answer or close what waits, run, and close."""
    snapshot = await graph.aget_state(config)
    mark("state_read")
    waiting = _pending(snapshot)
    resume = dict(payload.get("resume") or {})
    # A card tap copies the origin of the run that showed the card, but the user is waiting for it.
    unasked = str(payload.get("origin") or "user_turn") != "user_turn" and not resume
    tapped = await _card_tap(runtime.svc.db, spec, payload, waiting, resume)
    if tapped is None:
        return
    payload, resume, text, code_tap = tapped
    reading = await _read_message(
        runtime.svc.db, spec, payload, waiting, snapshot, resume, text)
    state: Command[Any] | dict[str, Any] | None
    if resume.get("approvalId"):
        if waiting is None:
            if not snapshot.next:
                return
            state = None
        else:
            state = Command(resume=_gate_answer(resume))
    elif not reading.closing and waiting is not None and waiting.get("kind") in _TEXT_GATES:
        if _already_ran(snapshot, payload.get("job_id")) or not text:
            return
        await _answer_gate(runtime.svc.db, waiting.get("approval_id"))
        state = Command(resume={"text": text, **await runtime._inputs(payload)})
    else:
        state = await _new_turn(
            runtime, spec, payload, conversation, snapshot, waiting, text, reading, code_tap)
    config = {**(config or {}), "recursion_limit": RECURSION_LIMIT}
    mark("turn_ready")
    sent = Sent()
    async for item in _run_graph(runtime, graph, state, config, stream_mode, sent):
        yield item
    async for item in _close_turn(
            runtime, graph, spec, payload, config, ai, turn, text, unasked, sent):
        yield item
