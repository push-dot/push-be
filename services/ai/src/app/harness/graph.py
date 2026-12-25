from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import unicodedata
from collections.abc import Mapping
from datetime import UTC, datetime
from functools import partial
from typing import Annotated, Any, Final
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.runnables.config import var_child_runnable_config
from langgraph.config import get_config, get_stream_writer
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages
from langgraph.types import Command, interrupt
from pydantic import ValidationError
from typing_extensions import TypedDict

from app.domain.access_mode import AccessMode
from app.domain.errors import INSUFFICIENT_CREDITS, DomainError
from app.domain.ui_text import english_text
from app.framework.log_event import (
    MODEL_REFUSED,
    STREAM_STALLED,
    TOOL_HELD,
    TURN_EMPTY_REPLY,
    log_event,
)
from app.framework.models import _content
from app.framework.provider_failure import is_context_overflow
from app.framework.tasks import side_by_side
from app.framework.turn_times import mark, ran_tools
from app.framework.untrusted import as_data, ungrounded_mentions
from app.harness import rejection
from app.harness.answer_text import AnswerPart
from app.harness.approval import (
    APPROVE_ALWAYS,
    APPROVING,
    create_tool_approval,
    remember_site,
    site_granted,
    user_supplied,
)
from app.harness.approvals import insert_chat_approval
from app.harness.card_rows import MissingItem, kst_times
from app.harness.memory import (
    drop_unanswered_calls,
    memory_update,
    merge_memory,
    message_text,
    recovery_messages,
    shorten_tool_results,
    split_card_line,
)
from app.harness.message_order import provider_order
from app.harness.personal.prompt import fixed_system_message
from app.harness.policy import (
    FLOW_STARTS,
    TRUSTED_READS,
    WAITING_TOOLS,
    Decision,
    Exposure,
    Origin,
    Tier,
    decide,
    outbound_guard,
    standing_options,
)
from app.harness.reply_lang import english_note, named_document_language, turn_lang
from app.harness.sources import note_tool
from app.harness.state import ThreadMemory
from app.harness.status import (
    acting_user,
    job_of,
    running_job,
    thinking,
    tool_status,
    waiting,
    waiting_text,
    working,
)
from app.harness.tense import finished_summary
from app.harness.tools import (
    RETRY_WARNING,
    ToolContext,
    call_key,
    call_retrying,
    emit,
    to_structured_tool,
    write_done,
)
from app.harness.turn import _CAP, _dictated, drop_flow_notes, enter_flow, turn_model
from app.infrastructure.store_chat_jobs import user_message_id
from app.jsonutil import to_jsonable

_CAP_NOTE = "도구 호출 한도"
# The last answer of a capped turn hands the rest back to the user instead of stopping mid-task.
_OVER_NOTE = (
    "이번 요청에서 쓸 수 있는 도구 호출을 다 썼어요. 도구를 더 부르지 말고, 지금까지 확인한 내용으로 답해요. "
    "남은 일이 있을 때만 무엇이 남았는지 말하고, \"이어서 해 줘\"라고 보내면 이어서 한다고 알려요. "
    "도구, 호출, 한도 같은 말은 쓰지 않아요."
)
_EMPTY_NOTE = (
    "방금 답이 비어 있었어요. 도구를 부르지 말고, "
    "지금까지 확인한 내용으로 사용자에게 보낼 답을 글로 써요."
)
# The credits cannot cover another full call: one short answer without tools ends the turn.
_CLOSING_NOTES = {
    "RUNNING_TURNS": "지금 만들고 있는 다른 답변이 크레딧을 잡고 있어서 이번 답은 여기서 끝내야 해요. ",
    "BALANCE": "이번 달 사용량을 모두 써서 이번 답은 여기서 끝내야 해요. ",
}
_CLOSING_RULE = ("도구를 부르지 말고, 지금까지 확인한 내용으로 세 문장 안에 답해요. "
                 "크레딧과 사용량 안내는 답 뒤에 따로 붙으니 답에 쓰지 않아요.")
# Always the last words of such a turn. The first sentence of BALANCE is the one the app shows for an empty balance.
_CLOSING_TEXTS = {
    "RUNNING_TURNS": "크레딧이 부족해서 여기까지 확인했어요. 다른 답변이 끝나면 다시 보내 주세요.",
    "BALANCE": "이번 달 사용량을 모두 썼어요. 사용량은 다음 지급일에 다시 채워져요.",
}
# A blank answer is retried once, and the retry is still a blank answer when it has no text.
def _blank(reply) -> bool:
    return reply is None or (
        not getattr(reply, "tool_calls", None) and not _content(reply).strip()
    )


def _short_of(err: DomainError) -> str:
    """Why the hold could not grow, "" for any other error."""
    return str((err.details or {}).get("reason") or "") if err.code == INSUFFICIENT_CREDITS else ""


_REPEAT_NOTE = (
    "같은 읽기 도구를 세 번 불렀어요. 이번에는 실행하지 않았어요. "
    "도구를 더 부르지 말고 지금 가진 자료로 답해요."
)
# A Markdown link "[..](..)" and a check box "[ ]" / "[x]" are not placeholders.
# ASCII boundaries: a Korean suffix such as "OOO님" must not hide the word.
_PLACEHOLDER = re.compile(
    r"\[(?![ x]\])[^\]\n]{1,40}\](?!\()|(?<![A-Za-z0-9_])(?:OOO|TODO)(?![A-Za-z0-9_])")
# Under ALWAYS_ASK the app asks with a card that shows the change, so a reply that asks "넣을까요?" in plain
# text makes the user answer twice. Such a reply gets one more, silent try to call the tool instead.
_TEXT_CONFIRM = re.compile(
    r"(바꿀|고칠|저장할|추가할|넣을|지울|삭제할|등록할|수정할|반영할|적용할|보낼|지원할|수락할|거절할|올릴|남길|"
    r"팔로우할|업데이트할|진행할|드릴|이대로 할|그대로 할|이렇게 할)까요\s*[?？]?\s*$")
_MARKUP = re.compile(r"[*_`~#>|]+")
_SENTENCE_END = re.compile(r"(?<=[.?!？。])\s+|\n+")
_CARD_NOTE = (
    "바꾸는 일은 글로 묻지 말고 그 도구를 바로 불러요. 앱이 바꿀 내용을 담은 승인 카드로 사용자에게 물어요. "
    "무엇을 바꿀지 아직 모르면 도구를 부르지 말고 그대로 끝내요."
)
# Worst case is one agent and one tools step per counted call, plus the over-cap flush and final answer.
RECURSION_LIMIT: Final = 2 * _CAP + 4


class HarnessState(TypedDict, total=False):
    messages: Annotated[list, add_messages]
    user_id: str
    company_id: str | None
    conversation_id: str
    job_id: str
    access_mode: str
    # user_turn / check / briefing / routine: background runs never write on their own (F-40).
    origin: str
    tool_calls_used: int
    # Approval cards the user declined this turn; see harness/rejection.py.
    declines: int
    declined_tools: list[str]
    # Outside services the user has not connected (personal/connections.py).
    unconnected: list[str]
    # Terms 1.4 apply to the user (personal/terms.py). A missing key counts as not, unless no agreement is needed.
    terms_new: bool
    memory_on: bool | None
    bot: dict[str, Any] | None
    # The conversation's posting, only when the conversation's company owns it: {"id", "title"}.
    own_posting: dict[str, Any] | None
    # The system prompt of the last model call held other users' text (reference templates).
    others_in_prompt: bool
    # B-23: (tool, args hash) -> calls this turn, and the result the first call returned.
    tool_seen: dict[str, int]
    tool_cache: dict[str, str]
    # B-23: a third identical read forces a text-only answer.
    force_text: bool
    # The job's last retry: answer with what it has, no tools.
    final_attempt: bool
    # What the turn attached; start_document reads it, so the tools node needs it too.
    context: dict | None


class PersonalState(HarnessState, ThreadMemory, total=False):
    resume: dict | None
    intent: str | None
    quick_start: dict | None
    quick_start_done: bool
    # A website/app code build or an explicit Code-session request: the agent's open_code_session,
    # never the resume flow's steer or a document quick start.
    code_request: bool
    # A short website/app build request: the route writes a plan first when the thread is a bot's.
    # runtime sets it on every new text turn, so it never outlives the turn that asked.
    plan_ask: bool
    # This turn writes the plan: the agent gets read tools only, then the Code-or-close card follows.
    plan_write: bool
    # The approval id of the tapped "Code로 만들기" card, set every turn: the route opens the
    # session from the plan stored on it, with no model call.
    code_tap: str | None
    # Text the user sent while the flow ran with no gate open; resume_flow hands it over once.
    steer: str | None


_FLOW_DONE = {
    "cancelled": "서류 작성을 그만뒀어요.",
    "done": "서류 작업을 마쳤어요.",
}


_CARRY = ("inputs", "analysis", "drafts", "artifacts", "output_targets", "tone")


def _present(value: object) -> bool:
    return value not in (None, "", {}, [])


def _carried(current: dict) -> dict:
    return {key: current[key] for key in _CARRY if _present(current.get(key))}


def quick_start_resume(intent: object, current: dict | None = None) -> dict | None:
    if not isinstance(intent, str):
        return None
    current = current if isinstance(current, dict) else {}
    if intent == "match_posting":
        seed = {
            "status": "active", "phase": "intake",
            "work_mode": "resume_based", "scenario": "A",
        }
    elif intent == "fit":
        from app.harness.personal.resume.drafts import draft_text, drafts_from_chosen

        drafts = drafts_from_chosen(current.get("drafts"), current.get("inputs"))
        seed = {
            "status": "active",
            "phase": "analyze" if _present(current.get("inputs")) else "intake",
            "work_mode": "resume_based", "scenario": "E",
        }
        if draft_text(drafts):
            seed["drafts"] = drafts
    elif intent == "gaps":
        # A first run lists the gaps in the chat; the resume flow takes over once an analysis exists.
        if not _present(current.get("analysis")):
            return None
        seed = {
            "status": "active",
            "phase": "strategy",
            "work_mode": "resume_based", "scenario": "A",
            "strategy": {"focus": "bottleneck", "steps": [1, 2, 3]},
        }
    elif intent == "experience":
        seed = {
            "status": "active",
            "phase": "approach" if _present(current.get("analysis")) else "intake",
            "work_mode": "experience_blueprint",
        }
    elif intent == "boost":
        from app.harness.personal.resume.drafts import draft_text

        drafts = current.get("drafts") if isinstance(current.get("drafts"), dict) else {}
        if draft_text(drafts):
            seed = {
                "status": "active", "phase": "craft", "work_mode": "resume_based",
                "goto": "p3c_boost",
            }
        else:
            seed = {"status": "active", "phase": "intake", "work_mode": "resume_based"}
    else:
        return None
    return {**_carried(current), **seed}


def write_needs_approval(mode, tier, quick_start, tool: str | None = None, *,
                         supplied: bool = False, granted: bool = False,
                         exposure: Exposure = Exposure.NONE, dictated: bool = False,
                         origin: Origin = Origin.USER_TURN) -> bool:
    resolved = tier if isinstance(tier, Tier) or hasattr(tier, "metadata") else Tier(str(tier))
    return decide(mode, resolved, tool, quick_start=isinstance(quick_start, dict),
                  supplied=supplied, granted=granted, exposure=exposure,
                  dictated=dictated, origin=origin) is Decision.ASK


def _origin(state: Mapping[str, Any]) -> Origin:
    raw = state.get("origin") or Origin.USER_TURN
    try:
        return raw if isinstance(raw, Origin) else Origin(str(raw))
    except ValueError:
        return Origin.USER_TURN


def _result_text(result: Any) -> str:
    """A tool result as the text of its ToolMessage."""
    return json.dumps(kst_times(result), ensure_ascii=False)


_CARD_NOTES = {
    True: "사용자가 카드에서 승인했고 이미 끝난 일이에요. 카드에서 확인해 달라고 말하지 않아요.",
    False: "사용자가 승인했지만 실행되지 않았어요. 됐다고 말하지 말고 이유를 짧게 말해요.",
    None: "실행됐는지 확인되지 않았어요. 됐다고 말하지 말고 다시 하지도 말고, "
          "확인되지 않았다고 말해요.",
}


def _after_card(result: dict[str, Any], name: str, done: bool | None) -> str:
    """What the model reads after an approved card: the result as data, then our own line."""
    block = as_data(_result_text(result), name)
    return f"{block}\n[시스템] {_CARD_NOTES[done]}"


def _blocked_write(state: HarnessState, tool_name: str, summary: str, tier: str,
                   call_id: str, used: int, result: dict[str, Any],
                   approved: bool = False) -> Command[Any]:
    emit(_tool_event(tool_name, "err", summary, tier, result))
    content = (_after_card(result, tool_name, False) if approved
               else json.dumps(result, ensure_ascii=False))
    return _tool_command(
        state,
        [ToolMessage(content=content, tool_call_id=call_id)],
        {call_id},
        tool_calls_used=used + 1,
    )


async def _audit_refusal(db: Any, state: HarnessState, tool_name: str, args: Any,
                         reason: str) -> None:
    """Best effort: a refusal is still enforced when the audit row cannot be written."""
    try:
        from app.audit import AuditActor, record_audit_event
        origin = _origin(state)
        background = origin is not Origin.USER_TURN
        payload: dict[str, Any] = (
            args if isinstance(args, dict) else args.model_dump(mode="json"))
        await record_audit_event(
            db,
            event_code="tool.refused",
            trigger="check" if background else "bot_turn",
            step=("policy.outbound_guard" if reason == "SENSITIVE_VALUE_BLOCKED"
                  else "policy.loop_guard" if reason == "REPEATED_CALL"
                  else "policy.read_only"),
            actor=AuditActor(
                kind="check" if background else "bot_turn",
                user_id=state.get("user_id"),
            ),
            target_id=tool_name,
            args=payload,
            refusal_reason=reason,
        )
    except Exception as exc:
        logging.getLogger(__name__).warning("refusal audit not written: %s", type(exc).__name__)
        return


def loop_guard_card_id(conversation_id: str, job_id: str) -> str:
    return str(uuid5(NAMESPACE_URL, "push:loop-guard:" + conversation_id + ":" + job_id))


async def _loop_guard_card(db: Any, state: HarnessState) -> None:
    if db is None or not state.get("conversation_id") or not state.get("job_id"):
        return
    card = {
        "type": "choice",
        "id": loop_guard_card_id(state["conversation_id"], state["job_id"]),
        "kind": "LOOP_GUARD",
        "title": "같은 작업을 반복하고 있어서 멈췄어요",
        "options": [
            {"id": "retry_other", "label": "다른 방법으로 다시 해 줘"},
            {"id": "stop", "label": "여기서 멈춰"},
        ],
    }
    try:
        await insert_chat_approval(
            db, state["user_id"], state["conversation_id"], card, None)
    except Exception as exc:
        logging.getLogger(__name__).warning("loop guard card not saved: %s", type(exc).__name__)
        return
    waiting(card["id"], "answer")
    emit(card)


async def _audit_intent(db: Any, state: HarnessState, tool_name: str, args: Any) -> None:
    """Write the audit row a write tool needs before it runs. The caller refuses the write
    when this raises, so no exception is swallowed here. Arg values never leave this function."""
    from app.audit import AuditActor, record_audit_event
    origin = _origin(state)
    background = origin is not Origin.USER_TURN
    payload: dict[str, Any] = (
        args if isinstance(args, dict) else args.model_dump(mode="json"))
    await record_audit_event(
        db,
        event_code="tool.executing",
        trigger="check" if background else "bot_turn",
        step="tool.execute",
        actor=AuditActor(
            kind="check" if background else "bot_turn",
            user_id=state.get("user_id"),
        ),
        target_id=tool_name,
        args={"argKeys": sorted(payload.keys())},
        refusal_reason=None,
    )


def _exposure(state: dict, tools_by_name: dict) -> Exposure:
    """Where untrusted text sits in what the model sees: a result of a read that is not in
    TRUSTED_READS, the thread summary, which folds such results, or other users' templates in the
    system prompt."""
    messages = state.get("messages") or []
    names = {
        _parts(call)[2]: _parts(call)[0]
        for message in messages if isinstance(message, AIMessage)
        for call in message.tool_calls or []
    }
    last_human = max(
        (index for index, message in enumerate(messages) if isinstance(message, HumanMessage)),
        default=-1)
    folded = (state.get("summary") or "").strip() or state.get("others_in_prompt")
    found = Exposure.THREAD if folded else Exposure.NONE
    for index, message in enumerate(messages):
        if not isinstance(message, ToolMessage):
            continue
        tool = tools_by_name.get(names.get(message.tool_call_id))
        if tool is None or tool.name in TRUSTED_READS:
            continue
        if tool.tier not in (Tier.READ, Tier.EXTERNAL_READ):
            continue
        if index > last_human:
            return Exposure.RUN
        found = Exposure.THREAD
    return found


def _seen_text(state: dict) -> str:
    """What the user typed. Tool results and model output are untrusted: a URL on an external page
    must not count as one the user dictated."""
    return "\n".join(
        _content(message) for message in state.get("messages") or []
        if isinstance(message, HumanMessage))


def _given_text(state: Mapping[str, Any]) -> str:
    """What the user typed and the tools returned. An earlier PLACEHOLDER_ARGS refusal lists the
    placeholders itself, so it is left out, or the second try would pass."""
    parts: list[str] = []
    for message in state.get("messages") or []:
        if isinstance(message, ToolMessage):
            try:
                result = json.loads(message_text(message))
            except ValueError:
                result = None
            if isinstance(result, dict) and result.get("error") == "PLACEHOLDER_ARGS":
                continue
        elif not isinstance(message, HumanMessage):
            continue
        parts.append(message_text(message))
    return "\n".join(parts)


def _placeholders(args: Any, given: str) -> list[str]:
    """H-11: a write argument still holding a template placeholder never runs. A bracket or word
    that the model was given word for word is not its own placeholder."""
    found = (
        match
        for text in _arg_strings(args.model_dump(mode="json"), skip_ids=False)
        for match in _PLACEHOLDER.findall(text)
        if match not in given
    )
    return list(dict.fromkeys(found))


_DATA_RESULT = re.compile(r"\A<data\b[^>]*>\n(.*)\n</data>\Z", re.DOTALL)


def _tool_result_json(text: str) -> Any:
    """Tool results are stored as as_data blocks; read the JSON inside."""
    text = split_card_line(text.strip())[0]
    match = _DATA_RESULT.match(text)
    return json.loads(match.group(1) if match else text)


def _guides_read(messages: list[Any], current_call_id: str) -> frozenset[tuple[str, str]]:
    """A-29: (name, hash) of guide results earlier in this thread, excluding the call now."""
    call_ids = {
        str(call.get("id"))
        for message in messages
        if isinstance(message, AIMessage)
        for call in message.tool_calls or []
        if call.get("name") == "read_guide" and call.get("id") != current_call_id
    }
    originals = _original_results(messages)
    found: set[tuple[str, str]] = set()
    for message in messages:
        if not isinstance(message, ToolMessage):
            continue
        call_id = str(message.tool_call_id)
        if call_id not in call_ids:
            continue
        raw = originals.get(call_id)
        if raw is None:
            raw = _content(message)
        try:
            result = _tool_result_json(raw)
        except (TypeError, ValueError):
            continue
        if not isinstance(result, dict):
            continue
        name = result.get("name")
        digest = result.get("hash")
        if isinstance(name, str) and isinstance(digest, str):
            found.add((name, digest))
    return frozenset(found)


def _turn_guide_tools(messages: list[Any]) -> frozenset[str]:
    """Write tools declared by guides read since the last user message."""
    last_human = max(
        (index for index, message in enumerate(messages) if isinstance(message, HumanMessage)),
        default=-1)
    recent = messages[last_human + 1:]
    call_ids = {
        str(call.get("id"))
        for message in recent
        if isinstance(message, AIMessage)
        for call in message.tool_calls or []
        if call.get("name") == "read_guide"
    }
    found: set[str] = set()
    for message in recent:
        if not isinstance(message, ToolMessage):
            continue
        if str(message.tool_call_id) not in call_ids:
            continue
        try:
            result = _tool_result_json(_content(message))
        except (TypeError, ValueError):
            continue
        if not isinstance(result, dict):
            continue
        tools = result.get("tools")
        if isinstance(tools, (list, tuple, set, frozenset)):
            found.update(tool for tool in tools if isinstance(tool, str))
    return frozenset(found)


def _original_results(messages: list[Any]) -> dict[str, str]:
    """B-36: full tool results that shorten_tool_results replaced, kept on the stored message."""
    found: dict[str, str] = {}
    for message in messages:
        if not isinstance(message, ToolMessage):
            continue
        original = (getattr(message, "additional_kwargs", None) or {}).get("original_tool_result")
        if isinstance(original, str):
            found[str(message.tool_call_id)] = original
    return found


def _call_key(name: str, args: Any) -> str:
    return call_key(name, args)


def _job_tool_results(messages: list[Any], job_id: object) -> dict[str, dict]:
    """Successful results of this job's earlier calls, keyed by name and arguments.

    A rerun sees the first run's messages after its own USER row. Calls with no ToolMessage
    crashed before a result, so they are absent here and the runtime answers them separately.
    """
    try:
        wanted = str(user_message_id(UUID(str(job_id)))) if job_id else ""
    except ValueError:
        return {}
    if not wanted:
        return {}
    start = None
    for index, message in enumerate(messages):
        if isinstance(message, HumanMessage) and str(getattr(message, "id", "")) == wanted:
            start = index
            break
    if start is None:
        return {}
    calls: dict[str, dict] = {}
    results: dict[str, Any] = {}
    for message in messages[start + 1:]:
        if isinstance(message, HumanMessage):
            break
        if isinstance(message, AIMessage):
            for call in message.tool_calls or []:
                calls[str(call.get("id"))] = call
        elif isinstance(message, ToolMessage):
            results[str(message.tool_call_id)] = message
    found: dict[str, dict] = {}
    for call_id, call in calls.items():
        message = results.get(call_id)
        if message is None:
            continue
        raw = (getattr(message, "additional_kwargs", None) or {}).get("original_tool_result")
        if not isinstance(raw, str):
            raw = _content(message)
        try:
            result = _tool_result_json(raw)
        except (TypeError, ValueError):
            continue
        if not isinstance(result, dict) or "error" in result:
            continue
        found[_call_key(str(call.get("name")), call.get("args") or {})] = result
    return found


def tool_bundle(state: dict[str, Any], names: Any,
                writes: frozenset[str] = frozenset()) -> set[str]:
    """K-19: a fixed tool set per intent/connection, so the provider's tool schema cache holds.

    No tool search: the server picks the bundle. Plan turns and quick starts have their own fixed
    sets; a caller may narrow further with `connected_tools`. Once a guide is read this turn, write
    tools it does not declare are left out; read tools always stay.
    """
    from app.harness.personal.code_session import PLAN_READ_TOOLS
    from app.harness.personal.connections import hidden_tools
    from app.harness.personal.terms import withheld_tools

    def finish(available: set[str]) -> set[str]:
        guide_tools = state.get("guide_tools")
        if isinstance(guide_tools, (set, frozenset)) and guide_tools:
            return {name for name in available if name not in writes or name in guide_tools}
        return available

    available = {str(name) for name in names}
    connected = state.get("connected_tools")
    if isinstance(connected, (list, tuple, set, frozenset)):
        available &= {str(name) for name in connected}
    available -= hidden_tools(state.get("unconnected"))
    available -= withheld_tools(state)
    if state.get("plan_write"):
        return finish(available & set(PLAN_READ_TOOLS))
    quick = state.get("quick_start")
    if isinstance(quick, dict):
        picked = {str(name) for name in (quick.get("read_tools") or ())}
        picked |= {str(name) for name in (quick.get("write_tools") or ())}
        if picked:
            return finish(available & picked)
    return finish(available)


def _grounding_text(state: dict[str, Any]) -> str:
    """What the user and the evidence actually said; model output is not grounding."""
    parts = [_seen_text(state)]
    for message in state.get("messages") or []:
        if isinstance(message, ToolMessage):
            parts.append(message_text(message))
    context = state.get("context")
    if isinstance(context, dict):
        parts.append(str(context.get("evidenceText") or ""))
    return "\n".join(part for part in parts if part)


def _arg_strings(value: Any, key: str = "", *, skip_ids: bool = True) -> list[str]:
    if skip_ids and isinstance(key, str) and (
        key == "id" or key.endswith("_id") or key.endswith("_ids") or key.endswith("Ids")
    ):
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        found: list[str] = []
        for child_key, child in value.items():
            found.extend(_arg_strings(child, str(child_key), skip_ids=skip_ids))
        return found
    if isinstance(value, (list, tuple)):
        found = []
        for child in value:
            found.extend(_arg_strings(child, key, skip_ids=skip_ids))
        return found
    return []


def _ungrounded_write(state: Any, tool: Any, args: Any) -> list[str]:
    """B-24: a URL, email or amount in a write that the conversation/evidence never held."""
    if tool.tier in (Tier.READ, Tier.EXTERNAL_READ):
        return []
    context = _grounding_text(state)
    found: list[str] = []
    for text in _arg_strings(args.model_dump(mode="json")):
        found.extend(ungrounded_mentions(text, context))
    return list(dict.fromkeys(found))


def leave_flow(summary: str, **update) -> Command:
    return Command(
        update={"messages": [SystemMessage(content=summary)], **update},
        goto="agent",
    )


def _resume_dict(state: dict) -> dict:
    raw = state.get("resume") or {}
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return {}
    return raw if isinstance(raw, dict) else {}


def _human_text(state: dict) -> str:
    for message in reversed(state.get("messages") or []):
        if isinstance(message, HumanMessage):
            return _content(message)
    return ""


def _pages_read(messages: list[Any]) -> dict[str, str]:
    """The pages read_page returned since the user's last message, by the link asked for."""
    asked: dict[str, str] = {}
    pages: dict[str, str] = {}
    for message in messages:
        if isinstance(message, HumanMessage):
            asked, pages = {}, {}
        elif isinstance(message, AIMessage):
            asked |= {
                str(call["id"]): str(call["args"].get("url") or "")
                for call in message.tool_calls if call["name"] == "read_page"
            }
        elif isinstance(message, ToolMessage) and message.tool_call_id in asked:
            # The result sits between the two lines of its <data> wrapper.
            body = message_text(message)
            if body.startswith("<data "):
                body = body.partition("\n")[2].rpartition("\n")[0]
            try:
                result = json.loads(body)
            except ValueError:
                continue
            if isinstance(result, dict) and isinstance(result.get("text"), str):
                pages[asked[message.tool_call_id]] = result["text"]
    return pages


_RESUME_FIX = ("고쳐", "고치", "맞춰", "맞추", "개선", "tailor", "improve")


def _wants_resume_fix(text: str) -> bool:
    folded = text.casefold()
    return any(mark in folded for mark in _RESUME_FIX)


def _attachment_inputs(state: dict) -> dict:
    context = state.get("context") if isinstance(state.get("context"), dict) else {}
    attachments = []
    for item in context.get("evidenceIds") or []:
        text = str(item).strip()
        if text and text not in attachments:
            attachments.append(text)
    inputs = {"attachments": attachments}
    document_id = context.get("documentId")
    if document_id:
        inputs["documentId"] = str(document_id)
    return inputs


async def _resume_from_attachment(db, state: dict) -> dict | None:
    if state.get("intent"):
        return None
    if not _wants_resume_fix(_human_text(state)):
        return None
    inputs = _attachment_inputs(state)
    if not inputs.get("attachments") and not inputs.get("documentId"):
        return None
    from app.harness.personal.resume.profile_document import resolve_uploaded_source

    stamped = await resolve_uploaded_source(db, {"user_id": state.get("user_id"), "inputs": inputs})
    found = stamped.get("inputs") if isinstance(stamped, dict) else None
    if not isinstance(found, dict) or found.get("source") != "external":
        return None
    return quick_start_resume("match_posting", {"inputs": found})


async def _stored_plan(db, approval_id) -> dict:
    """The title and brief the plan step stored on the Code-or-close card."""
    try:
        row = await db.q().fetchrow(
            "SELECT tool_args FROM approvals WHERE id = $1", UUID(str(approval_id)))
    except (ValueError, TypeError):
        return {}
    raw = row["tool_args"] if row else None
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return {}
    return raw if isinstance(raw, dict) else {}


def _route_resume(state: PersonalState) -> str:
    if state.get("code_tap"):
        return "end"
    if state.get("plan_write") or state.get("code_request"):
        return "agent"
    if state.get("quick_start_done"):
        return "end"
    if _resume_dict(state).get("status") == "active":
        return "resume_flow"
    return "agent"


def _after_resume(state: PersonalState) -> str:
    status = _resume_dict(state).get("status")
    if status == "active":
        return "resume_flow"
    return "end" if status == "done" else "agent"


def _public_resume(result: dict) -> dict:
    from app.harness.personal.resume.state import ResumeState

    return {key: result[key] for key in ResumeState.model_fields if key in result}


def _child_resume(state: dict) -> dict:
    child = dict(_resume_dict(state))
    for key in ("conversation_id", "user_id", "access_mode"):
        if not child.get(key):
            child[key] = state.get(key) or ""
    # Every turn is a new job; the stored id would point usage and gate ids at a finished one.
    child["job_id"] = state.get("job_id") or child.get("job_id") or ""
    child.setdefault("status", "active")
    child.setdefault("phase", "mode_select")
    steer = str(state.get("steer") or "").strip()
    if steer:
        inputs = dict(child.get("inputs") or {})
        said = [str(item) for item in inputs.get("steer") or []]
        if steer not in said:
            inputs["steer"] = [*said, steer]
        named = named_document_language(steer)
        if named is not None:
            inputs["document_language"] = named
        child["inputs"] = inputs
    return child


def _stream_writer():
    try:
        return get_stream_writer()
    except Exception:
        return lambda _chunk: None


async def _mirror_resume(db, conversation_id: str | None, resume: dict) -> None:
    if db is None or not conversation_id:
        return
    await db.q().execute(
        "UPDATE conversations SET resume_state = $2::jsonb WHERE id = $1",
        conversation_id,
        json.dumps(resume, ensure_ascii=False),
    )


def _parts(call: Any) -> tuple[str, dict, str]:
    if isinstance(call, dict):
        return call["name"], call.get("args") or {}, call["id"]
    return call.name, call.args or {}, call.id


def _goto_after_tools(state: HarnessState, answered: set[str]) -> str:
    left = [call for call in _open_calls(state) if _parts(call)[2] not in answered]
    return "tools" if left else "agent"


def _tool_command(state: HarnessState, messages: list, answered: set[str], **update) -> Command:
    payload = {"messages": messages, **update}
    return Command(update=payload, goto=_goto_after_tools(state, answered))


def _open_calls(state: HarnessState) -> list:
    messages = state.get("messages") or []
    last_ai = None
    last_with_calls = None
    for message in messages:
        if isinstance(message, AIMessage):
            last_ai = message
            if message.tool_calls:
                last_with_calls = message
    if last_with_calls is None or last_ai is not last_with_calls:
        # The agent has answered since: a closed card's other calls must not run after that answer.
        return []
    answered = {
        message.tool_call_id
        for message in messages
        if isinstance(message, ToolMessage)
    }
    return [call for call in last_with_calls.tool_calls if call["id"] not in answered]


def _utc_now() -> str:
    now = datetime.now(UTC)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def _safe_result(result) -> dict | None:
    if not isinstance(result, dict):
        return None
    safe = {
        key: value
        for key, value in result.items()
        if key in {"changeId", "error", "entered", "status", "id"}
        and (
            isinstance(value, (bool, int))
            or (isinstance(value, str) and len(value) <= 120)
        )
    }
    return safe or None


def _tool_event(name: str, state: str, summary: str, tier: str, result: dict | None = None,
                retried: bool = False, started_at: str | None = None,
                label: str | None = None, declined: bool = False) -> dict:
    now = _utc_now()
    text = finished_summary(summary) if state == "ok" else summary
    event = {
        "type": "tool",
        "name": name,
        "state": state,
        "summary": text if len(text) <= 80 else text[:79] + "…",
        "tier": tier,
        "label": label or tool_status(name),
        # A client drops a frame whose state it does not know, so a declined card stays "err" there.
        "status": ("cancelled" if declined
                   else {"run": "running", "wait": "waiting", "ok": "done", "err": "failed"}[state]),
        "startedAt": started_at or now,
    }
    if state in ("ok", "err"):
        event["endedAt"] = now
    safe = _safe_result(result)
    if safe is not None:
        event["result"] = safe
    if retried:
        event["warning"] = RETRY_WARNING
    return event


def _tool_chunk(chunk) -> bool:
    return bool(getattr(chunk, "tool_call_chunks", None) or getattr(chunk, "tool_calls", None))


REFUSAL_NOTICE = "이 요청은 AI 제공사가 답하지 않았어요"
LENGTH_NOTICE = "답변이 길어 일부가 잘렸어요."
STALL_NOTICE = "응답이 멈춰 잠시 중단됐어요. 다시 시도해 주세요."
ATTACHED_NOTE = (
    "사용자가 바로 다음 메시지에 붙인 파일이에요. '이 파일'은 이 파일이에요. 내용이 아래에 있으니 서류 목록에서 "
    "다시 찾거나 어느 파일인지 묻지 말고 이 내용으로 답해요. 이름이 같은 파일이 더 있어도 document_id로 구분해요. "
    "뒷부분이 잘렸으면 그 id로 get_document를 불러요.\n"
)
CONTINUATION_NOTE = (
    "앞선 답변이 중간에 끊겼고, 사용자는 앞부분을 이미 봤어요. 끊긴 곳의 바로 다음 글자부터 이어서 써요. "
    "단어 중간에서 끊겼으면 그 단어의 남은 글자부터 써요. 이어 쓴다는 안내나 인사말 없이, 이미 쓴 내용을 반복하지 않고, "
    "말투와 형식은 앞부분과 똑같이 해요."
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


def _finish_reason(message) -> str:
    meta = getattr(message, "response_metadata", None) or {}
    return str(meta.get("finish_reason") or "").strip().lower()


def _refused_reply(text: str, *, user_id: str, conversation_id: str, job_id: str):
    emit({"type": "notice", "text": REFUSAL_NOTICE})
    log_event(
        MODEL_REFUSED,
        user_id=user_id,
        conversation_id=conversation_id,
        job_id=job_id,
        reason="content_filter",
    )
    return AIMessage(content=f"{text}\n\n{REFUSAL_NOTICE}" if text else REFUSAL_NOTICE)


async def _complete(chat, messages, *, text_only: bool = False, quiet: bool = False,
                    user_id: str = "", conversation_id: str = "",
                    first_chunk_timeout: float | None = None,
                    idle_chunk_timeout: float | None = None):
    job_id = str(getattr(chat, "job_id", "") or "")
    first_limit = FIRST_CHUNK_TIMEOUT_S if first_chunk_timeout is None else first_chunk_timeout
    idle_limit = CHUNK_IDLE_TIMEOUT_S if idle_chunk_timeout is None else idle_chunk_timeout
    streams = getattr(chat, "astream", None) is not None
    live = streams and not text_only and not quiet

    async def run_once(source, run_messages, *, attempt: int, before: str, last: bool):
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

    async def run(source, run_messages, *, before: str = "", last: bool = False):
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


def _continued(messages, said: str) -> list[Any]:
    """The request that goes on after `said`. Without visible text it is the same request again: a provider can
    refuse an empty assistant message."""
    if not said.strip():
        return [*messages]
    return [*messages, AIMessage(content=said), SystemMessage(content=CONTINUATION_NOTE)]


def _continuing(chat):
    """The same model with the least thinking: going on needs none, and thinking takes room from the text."""
    make = getattr(chat, "continuing", None)
    return chat if make is None else make()


def _asks_in_text(state: dict, reply) -> bool:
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


def bot_prompt(prompt: str, bot: dict[str, Any] | None) -> str:
    """The system prompt of a thread. A bot thread exists only in the app, where the model is a
    Bot and never an 에이전트, so the bot's line takes the place of the prompt's first line. The app
    also says 플랜 where the web says 요금제."""
    if not bot:
        return prompt
    # Names and titles are written by users and employers. Quoted, they stay data.
    quote = partial(json.dumps, ensure_ascii=False)
    if bot.get("kind") == "push":
        name, helps = "Push Bot", "구직자의 커리어를"
    else:
        name = f"{bot.get('name') or bot.get('company')} Bot"
        helps = f"{quote(bot.get('company') or '')} 회사에 지원하는 구직자를"
    line = f"당신은 Push에서 {helps} 돕는 {quote(name)}이에요."
    if bot.get("postingId"):
        title = quote(bot.get("postingTitle") or "제목 없음")
        line += f" 기준 공고: {title} (posting_id {bot['postingId']})."
    line += f" 자신을 말할 때는 {quote(name)}이나 Bot이라고 하고, 에이전트라고 하지 않아요."
    return line + "\n" + prompt.partition("\n")[2].replace("요금제", "플랜")


async def _or_nothing(read) -> list:
    """A read the prompt can do without."""
    try:
        return await read
    except Exception as exc:
        logging.getLogger(__name__).warning("prompt read failed: %s", type(exc).__name__)
        return []


async def _prompt_reads(db, state: dict) -> list:
    """What a personal Bot's prompt is built from, in the order the agent node names it."""
    from app.harness.personal.conversation_memory import recall_lines
    from app.harness.personal.memories import memory_bot_id, memory_lines
    from app.harness.personal.memory_topics import topic_titles
    from app.harness.personal.open_questions import open_questions
    from app.harness.personal.reference import reference_lines
    from app.harness.personal.upcoming import active_work_lines, company_bot_lines

    user = state.get("user_id")
    bot: Any = state.get("bot")
    mine = memory_bot_id(bot)
    push = isinstance(bot, dict) and bot.get("kind") == "push"
    return await side_by_side(
        _or_nothing(reference_lines(db, user, state.get("conversation_id"))),
        _or_nothing(memory_lines(db, user, mine)),
        _or_nothing(topic_titles(db, user, mine)),
        recall_lines(db, state),
        active_work_lines(db, user, job_id=state.get("job_id")),
        company_bot_lines(db, user) if push else asyncio.sleep(0),
        open_questions(db, state.get("conversation_id")),
    )


def build_harness_graph(spec, checkpointer, *, model, db, core):
    tools_by_name = {tool.name: tool for tool in spec.tools}
    structured = {tool.name: to_structured_tool(tool) for tool in spec.tools}
    write_names = frozenset(
        name for name, tool in tools_by_name.items()
        if tool.tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE))
    labels: dict[str, str] = {}
    if spec.id == "personal":
        from app.harness.personal.tool_core import CARD_LABEL as labels

    async def agent(state: dict) -> dict:
        # personal.tools imports this module, so the import stays lazy.
        from app.harness.personal.google_tools import now_note

        messages = list(state.get("messages") or [])
        answered = 0
        while answered < len(messages) and isinstance(messages[-1 - answered], ToolMessage):
            answered += 1
        if answered:
            mark("tool_done")
            ran_tools(answered)
        else:
            mark("graph_started")
        # O-143: a routine/check/briefing run sees only its own SQL candidates and
        # recent decisions, not the user's memories, open questions or active work.
        background = _origin(state) is not Origin.USER_TURN
        lines: list[str] = []
        quick_block: SystemMessage | None = None
        kept: list[str] = []
        titles: list = []
        recalled: list[str] = []
        work = digest = asked = None
        if spec.id == "personal" and not background:
            lines, kept, titles, recalled, work, digest, asked = await _prompt_reads(db, state)
            mark("prompt_reads")
            quick = state.get("quick_start")
            if isinstance(quick, dict) and quick.get("instruction"):
                sheet = json.dumps(quick.get("inputs") or {}, ensure_ascii=False)
                quick_block = SystemMessage(
                    content=quick["instruction"] + "\n시트 입력: " + sheet)
        chat = turn_model.get() or model
        model_name = str(getattr(getattr(chat, "ai", None), "model", "") or "")
        fixed = fixed_system_message(
            spec.prompt, cache=model_name.startswith("anthropic/")
        )
        rest = (
            messages[1:]
            if messages and isinstance(messages[0], SystemMessage)
            else messages
        )
        rest = provider_order(rest)
        facts_block = topics_block = past_block = attached_block = None
        if spec.id == "personal" and not background:
            if kept:
                facts_block = SystemMessage(
                    content=as_data("\n".join(kept), "user_memories", None))
            if titles:
                # Titles only: the body is read on demand, so it never grows the fixed prompt.
                listed = "\n".join(f"{t['slug']}: {t['title']}" for t in titles)
                topics_block = SystemMessage(content=as_data(listed, "memory_topics", None))
            from app.harness.personal.conversation_memory import PAST_NOTE

            if recalled:
                # Only on a hit, so a user without the consent pays no prompt tokens for it.
                past_block = SystemMessage(
                    content=PAST_NOTE + as_data("\n\n".join(recalled), "past_conversations", None))
            attached = (state.get("context") or {}).get("evidenceText")
            if attached:
                attached_block = SystemMessage(
                    content=ATTACHED_NOTE + as_data(attached, "attached_sources", None))
        about = None if background else (spec.context(state) if spec.context is not None else None)
        remembered = "" if background else (state.get("summary") or "").strip()
        extras: list[SystemMessage] = []
        if remembered:
            extras.append(SystemMessage(content=as_data(remembered, "summary", None)))
        # 시각은 분마다 바뀌니 고정 프롬프트 캐시를 깨지 않게 별도 메시지로 둬요.
        extras.append(SystemMessage(content=now_note(datetime.now(UTC))))
        if about:
            extras.append(SystemMessage(content=about))
        if spec.id == "personal" and not background:
            from app.harness.personal.prompt import made_for_note

            if made_for := made_for_note(_resume_dict(state)):
                extras.append(SystemMessage(content=made_for))
        from app.harness.personal.code_session import code_off
        from app.harness.personal.connections import unconnected_note
        from app.harness.personal.terms import withheld_note, withheld_tools

        # A service the terms withhold is named once, by withheld_note, not also as unconnected.
        withheld = withheld_tools(state)
        missing = unconnected_note(state.get("unconnected"), set(structured) - withheld)
        if missing:
            extras.append(SystemMessage(content=missing))
        # Only the personal Bot reads the agreement. open_code_session stays registered while Code is off.
        if spec.id == "personal":
            switched_on = set(structured) - ({"open_code_session"} if code_off() else set())
            closed = withheld_note(state, switched_on)
            if closed:
                extras.append(SystemMessage(content=closed))
        from app.harness.personal.memory_consent import switch_note

        # Only where memory came up: the other prompts stay as they are.
        about_memory = any(word in str(m.content).lower() for m in rest
                           for word in ("메모리", "기억", "memory", "remember"))
        memory = switch_note(state.get("memory_on")) if about_memory else None
        if memory:
            extras.append(SystemMessage(content=memory))
        if attached_block is not None:
            # Next to the message it came with, after the earlier turns.
            asked_at = max((i for i, m in enumerate(rest) if isinstance(m, HumanMessage)), default=0)
            rest = [*rest[:asked_at], attached_block, *rest[asked_at:]]
        if past_block is not None:
            extras.append(past_block)
        if topics_block is not None:
            extras.append(topics_block)
        if facts_block is not None:
            extras.append(facts_block)
        if spec.id == "personal" and not background:
            # A-28: identity, quick start, reference samples and live context are variable blocks
            # after the fixed prompt, never part of messages[0].
            identity = spec.identity(state.get("bot")) if spec.identity is not None else None
            if identity:
                extras.append(SystemMessage(content=identity))
            from app.harness.personal.prompt import reply_language_note

            if turn_lang.get() != "en":
                extras.append(SystemMessage(content=reply_language_note("ko")))
            if quick_block is not None:
                extras.append(quick_block)
            if lines:
                extras.append(
                    SystemMessage(
                        content=as_data("\n".join(lines), "reference_samples")
                    )
                )
            if work:
                extras.append(SystemMessage(content=work))
            if digest:
                extras.append(SystemMessage(content=digest))
            if asked:
                extras.append(SystemMessage(content=asked))
        if turn_lang.get() == "en":
            extras.append(SystemMessage(content=english_note()))
        messages = [fixed, *extras, *rest]
        stopped = int(state.get("declines") or 0) >= rejection.MAX_DECLINES
        repeated = bool(state.get("force_text"))
        over = (
            stopped or repeated or int(state.get("tool_calls_used") or 0) >= _CAP
            or bool(state.get("final_attempt"))
        )
        if over:
            note = (
                rejection.STOP_NOTE
                if stopped
                else _REPEAT_NOTE
                if repeated
                else _OVER_NOTE
            )
            messages = [*messages, SystemMessage(content=note)]
        from app.harness.personal.code_session import PLAN_NOTE

        plan_only = bool(state.get("plan_write"))
        guide_tools = _turn_guide_tools(state.get("messages") or [])
        offered_names = tool_bundle(
            {**state, "guide_tools": guide_tools}, structured.keys(), writes=write_names)
        offered = [tool for name, tool in structured.items() if name in offered_names]
        if plan_only:
            messages = [*messages, SystemMessage(content=PLAN_NOTE)]
        shortened = shorten_tool_results(messages)
        if shortened:
            by_id = {m.id: m for m in shortened}
            messages = [by_id.get(getattr(m, "id", None), m) for m in messages]
        messages = drop_unanswered_calls(messages)
        target = chat if over else chat.bind_tools(offered)
        thinking()
        mark("context_ready")

        async def call(run_messages: list[Any]) -> Any:
            return await _complete(
                target,
                run_messages,
                text_only=over,
                quiet=plan_only,
                user_id=str(state.get("user_id") or ""),
                conversation_id=str(state.get("conversation_id") or ""),
            )

        short = ""
        try:
            reply = await call(messages)
        except DomainError as err:
            short = _short_of(err) if hasattr(chat, "closing") else ""
            if not short and not is_context_overflow(err):
                raise
            reply = None
            if short:
                closing = [*messages, SystemMessage(content=_CLOSING_NOTES[short] + _CLOSING_RULE)]
                if turn_lang.get() == "en":
                    closing.append(SystemMessage(content=english_note()))
                reply = await _complete(
                    chat.closing(), closing, text_only=True, quiet=plan_only,
                    user_id=str(state.get("user_id") or ""),
                    conversation_id=str(state.get("conversation_id") or ""))
                text = _CLOSING_TEXTS[short]
                text = english_text(text) if turn_lang.get() == "en" else text
                said = "" if _blank(reply) or _content(reply) == LENGTH_NOTICE else _content(reply).rstrip()
                emit({"token": f"\n\n{text}" if said and not plan_only else text})
                reply = AIMessage(content=f"{said}\n\n{text}" if said else text)
            else:
                async for retry_messages in recovery_messages(messages, remembered, chat):
                    try:
                        reply = await call(retry_messages)
                        break
                    except DomainError as again:
                        if not is_context_overflow(again):
                            raise
                if reply is None:
                    raise

        def log_empty(reply, attempt: int) -> None:
            meta = getattr(reply, "response_metadata", None) or {}
            log_event(
                TURN_EMPTY_REPLY,
                user_id=str(state.get("user_id") or ""),
                conversation_id=str(state.get("conversation_id") or ""),
                job_id=str(state.get("job_id") or ""),
                capped=bool(over),
                attempt=attempt,
                finish_reason=str(meta.get("finish_reason") or ""),
                dropped_tool_call=bool(meta.get("dropped_tool_call")),
            )

        if not plan_only and _blank(reply):
            log_empty(reply, 1)
            retry_messages = [*messages, SystemMessage(content=_EMPTY_NOTE)]
            if turn_lang.get() == "en":
                retry_messages.append(SystemMessage(content=english_note()))
            retry = await call(retry_messages)
            if _blank(retry):
                log_empty(retry, 2)
            if retry is not None:
                reply = retry
        if not over and not short and _asks_in_text(state, reply):
            # Not streamed: the question is already on screen, and only a card may follow it.
            retry = await target.ainvoke([*messages, reply, SystemMessage(content=_CARD_NOTE)])
            if getattr(retry, "tool_calls", None):
                reply = AIMessage(content=_content(reply), tool_calls=retry.tool_calls)
        if plan_only and reply is not None and not getattr(reply, "tool_calls", None):
            # plan_card replaces this reply with the cleaned plan through add_messages' id match.
            reply.id = reply.id or uuid4().hex
        update = (
            {"others_in_prompt": bool(lines), "code_request": False}
            if spec.id == "personal" else {}
        )
        if getattr(reply, "tool_calls", None):
            mark("tool_call_known")
        # Shortened copies go back under their ids, so later calls see the same text.
        stored = [*shortened, reply] if reply is not None else list(shortened)
        return {"messages": stored, **update} if stored else update

    def _context(state: dict, call_id: str, mode: AccessMode, exposure: Exposure,
                 supplied: bool | None = None) -> ToolContext:
        bot_raw: Any = state.get("bot")
        bot: dict[str, Any] = bot_raw if isinstance(bot_raw, dict) else {}
        bot_id = bot.get("id")
        return ToolContext(
            user_id=acting_user(state),
            company_id=state.get("company_id"),
            conversation_id=str(state.get("conversation_id") or ""),
            job_id=str(state.get("job_id") or ""),
            tool_call_id=call_id,
            db=db,
            core=core,
            access_mode=mode.value,
            origin=_origin(state).value,
            supplied=supplied,
            exposure=exposure,
            user_text=_seen_text(state),
            bot_id=str(bot_id) if bot_id else None,
            bot_kind=str(bot.get("kind")) if bot.get("kind") else None,
            read_guides=_guides_read(state.get("messages") or [], call_id),
            original_results=_original_results(state.get("messages") or []),
            stored_results=_job_tool_results(
                state.get("messages") or [], state.get("job_id")),
            turn={
                "text": _human_text(state),
                "context": state.get("context") or {},
                "posting_id": bot.get("postingId"),
                "read": _pages_read(state.get("messages") or []),
            },
        )

    def _callable(state: dict, name: str):
        """The tool a call may run: the bundle the server bound for this intent, nothing else."""
        if name not in tool_bundle(state, tools_by_name):
            return None
        return tools_by_name.get(name)

    def _read_batch(state: dict, pending: list, room: int, mode: AccessMode) -> list:
        """The leading run of pending calls that only read inside Push and never ask: they can run
        together. An outside read, a write, an unknown tool or bad args ends the run."""
        exposure = _exposure(state, tools_by_name)
        batch = []
        seen_keys: set[str] = set()
        already = state.get("tool_seen") or {}
        for call in pending[:room]:
            name, raw_args, call_id = _parts(call)
            tool = _callable(state, name)
            if (tool is None or tool.tier is not Tier.READ or name in FLOW_STARTS or name in WAITING_TOOLS
                    or write_needs_approval(mode, tool.tier, state.get("quick_start"), name,
                                            exposure=exposure, origin=_origin(state))):
                break
            try:
                args = tool.args_model.model_validate(raw_args)
            except ValidationError:
                break
            key = _call_key(name, args)
            if key in already or key in seen_keys:
                break
            seen_keys.add(key)
            batch.append((tool, args, call_id))
        return batch

    async def _run_reads(state: dict, batch: list, used: int, mode: AccessMode) -> Command:
        # None of the batch's results existed when the model made these calls, so one exposure holds.
        exposure = _exposure(state, tools_by_name)
        lines = []
        for tool, args, _call_id in batch:
            meta = structured[tool.name].metadata
            lines.append((meta["summary"](args), meta["tier"].value))
        working(tool_status(batch[0][0].name))
        started: dict[str, str] = {}
        for (tool, _args, call_id), (summary, tier) in zip(batch, lines, strict=True):
            started[call_id] = _utc_now()
            emit(_tool_event(tool.name, "run", summary, tier, started_at=started[call_id]))

        async def one(item, line):
            tool, args, call_id = item
            summary, tier = line
            result, ok, retried = await call_retrying(
                tool, args, _context(state, call_id, mode, exposure))
            if isinstance(result, Command):
                return result
            emit(_tool_event(tool.name, "ok" if ok else "err", summary, tier, result, retried,
                             started_at=started[call_id]))
            if ok:
                await note_tool(
                    tool.name, args, result, user_id=str(state.get("user_id") or ""), db=db)
            return ToolMessage(
                content=as_data(_result_text(result), tool.name),
                tool_call_id=call_id)

        results = await asyncio.gather(*(one(item, line) for item, line in zip(batch, lines, strict=True)))
        messages, flow = [], None
        for (tool, _args, call_id), (summary, tier), result in zip(batch, lines, results, strict=True):
            if not isinstance(result, Command):
                messages.append(result)
                continue
            # A read that opens a flow: the first one goes, as on the single path; a second waits.
            answer = {"entered": result.goto} if flow is None else {"error": "ONE_FLOW_AT_A_TIME"}
            emit(_tool_event(tool.name, "ok" if flow is None else "err", summary, tier, answer,
                             started_at=started[call_id]))
            flow = flow or result
            messages.append(ToolMessage(content=json.dumps(answer), tool_call_id=call_id))
        answered = {call_id for _tool, _args, call_id in batch}
        seen = dict(state.get("tool_seen") or {})
        cache = dict(state.get("tool_cache") or {})
        for (tool, args, _call_id), result in zip(batch, results, strict=True):
            if tool.tier is not Tier.READ:
                continue
            key = _call_key(tool.name, args)
            seen[key] = int(seen.get(key, 0)) + 1
            if isinstance(result, ToolMessage):
                cache[key] = result.content
        if flow is None:
            return _tool_command(
                state,
                messages,
                answered,
                tool_calls_used=used + len(batch),
                tool_seen=seen,
                tool_cache=cache,
            )
        update = dict(flow.update or {})
        update["messages"] = [*(update.get("messages") or []), *messages]
        update["tool_calls_used"] = used + len(batch)
        update["tool_seen"] = seen
        update["tool_cache"] = cache
        return Command(update=update, goto=flow.goto)

    def _declined(state: HarnessState, name: str, summary: str, tier: str, call_id: str,
                  used: int) -> Command:
        result = rejection.declined()
        emit(_tool_event(name, "err", summary, tier, result, declined=True))
        return _tool_command(
            state,
            [ToolMessage(content=json.dumps(result, ensure_ascii=False), tool_call_id=call_id)],
            {call_id},
            tool_calls_used=used + 1,
            declines=int(state.get("declines") or 0) + 1,
            declined_tools=[*(state.get("declined_tools") or []), name],
        )

    async def tools(state: HarnessState) -> Command:
        pending = _open_calls(state)
        used = int(state.get("tool_calls_used") or 0)
        if used >= _CAP:
            # One step answers every remaining call, so the cap cannot exhaust the recursion limit.
            return _tool_command(state, [
                ToolMessage(content=_CAP_NOTE, tool_call_id=_parts(call)[2]) for call in pending
            ], {_parts(call)[2] for call in pending})
        if int(state.get("declines") or 0) >= rejection.MAX_DECLINES:
            return _tool_command(state, [
                ToolMessage(content=rejection.STOP_NOTE, tool_call_id=_parts(call)[2]) for call in pending
            ], {_parts(call)[2] for call in pending})
        mode = AccessMode(state.get("access_mode") or AccessMode.AUTO)
        batch = _read_batch(state, pending, _CAP - used, mode)
        if len(batch) > 1:
            return await _run_reads(state, batch, used, mode)
        name, raw_args, call_id = _parts(pending[0])
        tool = _callable(state, name)
        bound = structured.get(name)
        if tool is None or bound is None:
            return _tool_command(
                state,
                [ToolMessage(content="unknown tool", tool_call_id=call_id)],
                {call_id},
                tool_calls_used=used + 1,
            )
        try:
            args = tool.args_model.model_validate(raw_args)
        except ValidationError:
            invalid = {"error": "INVALID_ARGS"}
            return _tool_command(
                state,
                [ToolMessage(content=json.dumps(invalid), tool_call_id=call_id)],
                {call_id},
                tool_calls_used=used + 1,
            )
        meta = bound.metadata
        summary = meta["summary"](args)
        # shortcut: an outside read goes out as READ, because the api-client's ToolTier has three
        # values and may not change shape before push-fe F3. Send EXTERNAL_READ once it knows it.
        tier = (Tier.READ if meta["tier"] is Tier.EXTERNAL_READ else meta["tier"]).value
        tool_tier = (meta or {}).get("tier")
        if tool_tier not in (Tier.READ, Tier.EXTERNAL_READ):
            placeholders = _placeholders(args, _given_text(state))
            if placeholders:
                blocked = {"error": "PLACEHOLDER_ARGS", "placeholders": placeholders}
                emit(_tool_event(tool.name, "err", summary, tier, blocked))
                return _tool_command(
                    state,
                    [ToolMessage(
                        content=json.dumps(blocked, ensure_ascii=False),
                        tool_call_id=call_id,
                    )],
                    {call_id},
                    tool_calls_used=used + 1,
                )
        origin = _origin(state)
        if mode is AccessMode.READ_ONLY and tool_tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE):
            blocked = {"error": "READ_ONLY", "message": "읽기 전용 모드라 실행하지 않았어요."}
            await _audit_refusal(db, state, tool.name, args, "READ_ONLY")
            return _blocked_write(state, tool.name, summary, tier, call_id, used, blocked)
        if tool_tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE):
            sensitive = outbound_guard(tool.name, args)
            if sensitive:
                blocked = {"error": "SENSITIVE_VALUE_BLOCKED", "kinds": sensitive}
                await _audit_refusal(db, state, tool.name, args, "SENSITIVE_VALUE_BLOCKED")
                return _blocked_write(state, tool.name, summary, tier, call_id, used, blocked)
        exposure = _exposure(state, tools_by_name)
        read_key = (
            _call_key(tool.name, args)
            if tool_tier in (Tier.READ, Tier.EXTERNAL_READ)
            else None
        )
        seen = dict(state.get("tool_seen") or {})
        cache = dict(state.get("tool_cache") or {})
        if read_key is not None:
            count = int(seen.get(read_key, 0))
            if count >= 2:
                seen[read_key] = count + 1
                answer = {"notice": _REPEAT_NOTE}
                emit(_tool_event(tool.name, "err", summary, tier, answer))
                if count == 2:
                    await _audit_refusal(db, state, tool.name, args, "REPEATED_CALL")
                    await _loop_guard_card(db, state)
                return _tool_command(
                    state,
                    [
                        ToolMessage(
                            content=json.dumps(answer, ensure_ascii=False),
                            tool_call_id=call_id,
                        )
                    ],
                    {call_id},
                    tool_calls_used=used + 1,
                    tool_seen=seen,
                    tool_cache=cache,
                    force_text=True,
                )
            if count == 1 and read_key in cache:
                seen[read_key] = count + 1
                emit(_tool_event(tool.name, "ok", summary, tier, {"cached": True}))
                return _tool_command(
                    state,
                    [ToolMessage(content=cache[read_key], tool_call_id=call_id)],
                    {call_id},
                    tool_calls_used=used + 1,
                    tool_seen=seen,
                    tool_cache=cache,
                )
        page = {}
        if meta["tier"] is Tier.EXTERNAL_READ:
            thread = state.get("conversation_id")
            page = {
                "supplied": await user_supplied(db, thread, state.get("user_id"), args.url),
                "granted": await site_granted(db, thread, args.url),
            }
        dictated = meta["tier"] is Tier.EXTERNAL_READ and _dictated(
            args.url, exposure, _seen_text(state), page["granted"])
        quick = state.get("quick_start")
        asks = write_needs_approval(
            mode, meta["tier"], quick, tool.name, **page, exposure=exposure, dictated=dictated,
            origin=origin)
        ungrounded = _ungrounded_write(state, tool, args)
        approved = False
        if ungrounded:
            asks = True
        if asks:
            log_event(
                TOOL_HELD,
                tool=tool.name,
                user_id=str(state.get("user_id") or ""),
                conversation_id=str(state.get("conversation_id") or ""),
                tier=tier,
                exposure=str(exposure),
                ungrounded=len(ungrounded),
            )
        if (
            asks
            and not ungrounded
            and not write_needs_approval(
                mode, meta["tier"], quick, tool.name, **page, origin=origin)
        ):
            logging.getLogger(__name__).warning(
                "tool %s held for the user: untrusted text in the thread (%s)",
                tool.name,
                exposure,
            )
        if asks and meta["approval_kind"] != "DOCUMENT_EDIT":
            if tool.name in (state.get("declined_tools") or []):
                return _declined(state, tool.name, summary, tier, call_id, used)
            if tool.name == "open_code_session":
                from app.harness.personal.code_session import code_refusal

                # No card for a session that cannot open. After a tap the tool checks again itself.
                refused = await code_refusal(
                    db, str(state.get("user_id")), str(state.get("conversation_id")), str(job_of(state)))
                if refused is not None:
                    return _blocked_write(state, tool.name, summary, tier, call_id, used, refused)
            if tool.name == "apply_to_posting":
                from app.harness.personal.apply_deadline import apply_refusal

                # No card for an application core would refuse. After a tap core checks again.
                refused = await apply_refusal(db, str(state.get("user_id")), getattr(args, "posting_id", None))
                if refused is not None:
                    return _blocked_write(state, tool.name, summary, tier, call_id, used, refused)
            try:
                event, created = await create_tool_approval(
                    db,
                    user_id=state.get("user_id"),
                    conversation_id=state.get("conversation_id"),
                    job_id=state.get("job_id"),
                    tool=tool,
                    args=args,
                    tool_call_id=call_id,
                    allow_always=standing_options(
                        tool.name, tier=tool_tier, mode=mode, origin=origin, exposure=exposure),
                )
            except MissingItem:
                return _blocked_write(state, tool.name, summary, tier, call_id, used, {
                    "error": "NOT_FOUND",
                    "message": "그 항목이 이미 없어서 묻지 않았어요. 사용자에게 없다고 알려 주세요.",
                })
            if created:
                asked = labels.get(tool.name)
                emit(_tool_event(
                    tool.name, "wait", summary, tier, label=waiting_text("confirm", asked)))
                waiting(event["id"], "confirm", asked)
                emit(event)
            answer = interrupt({
                "approval_id": event["id"],
                "awaiting": "approval",
                "kind": "TOOL_ACTION",
            }) or {}
            if answer.get("option_id") not in APPROVING:
                return _declined(state, tool.name, summary, tier, call_id, used)
            approved = True
            if answer.get("option_id") == APPROVE_ALWAYS:
                await remember_site(db, state.get("conversation_id"), args.url)
        ctx = _context(state, call_id, mode, exposure, page.get("supplied"))
        ctx.approved = approved
        working(tool_status(tool.name))
        started = _utc_now()
        emit(_tool_event(tool.name, "run", summary, tier, started_at=started))
        if tool_tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE) and db is not None:
            try:
                await _audit_intent(db, state, tool.name, args)
            except Exception as exc:
                logging.getLogger(__name__).warning(
                    "tool.executing audit failed: %s", type(exc).__name__)
                blocked = {
                    "error": "AUDIT_UNAVAILABLE",
                    "message": "기록을 남기지 못해서 실행하지 않았어요.",
                }
                return _blocked_write(
                    state, tool.name, summary, tier, call_id, used, blocked, approved)
        result, ok, retried = await call_retrying(tool, args, ctx)
        if isinstance(result, Command):
            entered = {"entered": result.goto}
            emit(_tool_event(tool.name, "ok", summary, tier, entered, started_at=started))
            said = json.dumps(entered)
            if ctx.approved and tool_tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE):
                said = _after_card(entered, tool.name, True)
            update = dict(result.update or {})
            update["messages"] = [
                *(update.get("messages") or []),
                ToolMessage(content=said, tool_call_id=call_id),
            ]
            update["tool_calls_used"] = used + 1
            update["tool_seen"] = seen
            update["tool_cache"] = cache
            return Command(update=update, goto=result.goto)
        tool_state = "ok" if ok else "err"
        emit(_tool_event(tool.name, tool_state, summary, tier, result, retried, started_at=started))
        if ok:
            await note_tool(
                tool.name, args, result, user_id=str(state.get("user_id") or ""), db=db)
        if ctx.approved and tool_tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE):
            content = _after_card(result, tool.name, write_done(tool.name, result))
        else:
            content = as_data(_result_text(result), tool.name)
        if read_key is not None:
            seen[read_key] = int(seen.get(read_key, 0)) + 1
            if ok:
                cache[read_key] = content
        return _tool_command(
            state,
            [ToolMessage(content=content, tool_call_id=call_id)],
            {call_id},
            tool_calls_used=used + 1,
            tool_seen=seen,
            tool_cache=cache,
        )

    def after_agent(state: HarnessState) -> str:
        return "tools" if _open_calls(state) else "end"

    if spec.build_graph is not None:
        return spec.build_graph(
            agent, tools, after_agent, checkpointer, db=db, core=core, tools_by_name=tools_by_name)

    use_resume = spec.id == "personal"
    if use_resume:
        from app.harness.personal.resume.graph import build_resume_graph

        subgraph = build_resume_graph(None, model=None, db=db)

        async def open_code_for_tap(state: PersonalState) -> dict:
            """The Code tap runs open_code_session itself, with the plan on the tapped card as the
            brief: no model call, so no other tool can run."""
            from app.harness.personal.code_session import (
                OpenCodeSessionArgs,
                tap_failure,
                tap_summary,
                titled_brief,
            )

            stored = await _stored_plan(db, state.get("code_tap"))
            title = stored.get("title") or "Code"
            plan = stored.get("brief") or ""
            args = OpenCodeSessionArgs(title=title, prompt=titled_brief(title, plan))
            tool = tools_by_name["open_code_session"]
            summary = structured[tool.name].metadata["summary"](args)
            working(tool_status(tool.name))
            started = _utc_now()
            emit(_tool_event(tool.name, "run", summary, tool.tier.value, started_at=started))
            ctx = _context(state, f"open-code:{job_of(state)}", AccessMode.AUTO, Exposure.NONE)
            result = to_jsonable(await tool.run(ctx, args))
            ok = "error" not in result
            emit(_tool_event(tool.name, "ok" if ok else "err", summary, tool.tier.value, result,
                             started_at=started))
            said = tap_summary(result.get("title") or title, plan) if ok else tap_failure(result.get("error"))
            emit({"token": said})
            return {"messages": [AIMessage(content=said)], "code_request": False}

        async def plan_card(state: PersonalState) -> dict:
            """Under the written plan: the Code-or-close card. The model may skip the `# ` title,
            so the plan is rebuilt with one; a reply with no body gets no card."""
            from app.harness.personal.code_session import (
                ask_open_code,
                plan_fallback_title,
                plan_reply,
            )

            reply = next((m for m in reversed(provider_order(list(state.get("messages") or [])))
                          if isinstance(m, AIMessage) and not getattr(m, "tool_calls", None)), None)
            _title, plan = plan_reply(
                _content(reply) if reply is not None else "",
                plan_fallback_title(_human_text(state)),
            )
            if not plan.partition("\n\n")[2].strip():
                emit({"token": "기획서를 만들지 못했어요. 한 번 더 보내 주세요."})
                return {}
            emit({"token": plan})
            await ask_open_code(db, state, plan)
            if reply is None:
                return {"messages": [AIMessage(content=plan)]}
            reply.id = reply.id or uuid4().hex
            return {"messages": [AIMessage(content=plan, id=reply.id)]}

        async def route(state: PersonalState) -> dict | Command:
            memory = await memory_update(
                list(state.get("messages") or []),
                state.get("summary") or "",
                turn_model.get() or model,
                thread=str(state.get("conversation_id") or "") or None,
            )

            def finish(result):
                return merge_memory(memory, result)

            if state.get("code_tap"):
                return finish(Command(update=await open_code_for_tap(state), goto=END))
            if state.get("plan_ask"):
                from app.harness.personal.code_session import _bot_id

                # Code can open only from a bot thread (open_code_session's NOT_BOT_THREAD check).
                if await _bot_id(db, str(state.get("conversation_id"))) is not None:
                    return finish({"plan_write": True})
            if state.get("code_request"):
                # The agent's open_code_session builds this; the resume flow must not capture it.
                # _route_resume sends it to the agent, which clears the per-turn flag.
                return finish({})
            if _resume_dict(state).get("status") == "active":
                return finish({})
            if state.get("quick_start_done"):
                return finish({})
            seed = quick_start_resume(state.get("intent"), _resume_dict(state))
            if seed is not None:
                return finish(enter_flow("resume_flow", resume=seed))
            attached = await _resume_from_attachment(db, state)
            if attached is not None:
                if _resume_dict(state).get("inputs"):
                    await drop_flow_notes(db, state.get("conversation_id"))
                return finish(enter_flow("resume_flow", resume=attached))
            from app.domain.quick_starts import quick_start_seed

            started = quick_start_seed(
                state.get("intent"), _human_text(state), state.get("context") or {})
            if started is None:
                return finish({})
            if started["intent"] == "find_postings":
                from app.domain.services import posting_match as matching

                result = await matching.run_quick_match(
                    db,
                    state.get("user_id"),
                    started["inputs"],
                    job_id=job_of(state),
                ) or {}
                text_out = result.get("text") or "조건에 맞는 공고가 없어요."
                payload = {"items": result.get("items") or [], "text": text_out}
                emit(_tool_event(
                    "find_matching_postings", "ok", "공고를 찾아요", Tier.READ.value, payload))
                emit({"token": text_out})
                return finish(Command(
                    update={
                        "messages": [AIMessage(content=text_out)],
                        "quick_start_done": True,
                    },
                    goto=END,
                ))
            return finish({"quick_start": started})

        async def resume_flow(state: PersonalState, config) -> dict | Command:
            parent_config = get_config()
            writer = _stream_writer()
            result = None
            async for mode, chunk in subgraph.astream(
                _child_resume(state), config, stream_mode=["custom", "values"],
            ):
                if mode == "custom" and isinstance(chunk, dict):
                    token = var_child_runnable_config.set(parent_config)
                    try:
                        writer(chunk)
                    finally:
                        var_child_runnable_config.reset(token)
                elif mode == "values" and isinstance(chunk, dict):
                    result = chunk
            resume = _public_resume(result or {})
            await _mirror_resume(db, state.get("conversation_id"), resume)
            status = str(resume.get("status") or "")
            if status == "done":
                # The flow already told the user; an agent turn here sees only the old request
                # and the summary, so it redoes the work or denies the result.
                said = (result or {}).get("reply")
                # A reply stamped by an earlier job was that turn's; this turn says its own line.
                # The flow stamps running_job(), which is "" when no run is bound (scripts, tests).
                if not (isinstance(said, str) and said.strip()
                        and (result or {}).get("reply_job") in {running_job(), job_of(state)}):
                    said = _FLOW_DONE["done"]
                    emit({"token": said})
                return {"messages": [AIMessage(content=said)], "resume": resume, "steer": None}
            summary = _FLOW_DONE.get(status)
            if summary is not None:
                return leave_flow(summary, resume=resume, steer=None)
            return {"resume": resume, "steer": None}

    graph = StateGraph(PersonalState if use_resume else HarnessState)
    graph.add_node("agent", agent)
    graph.add_node("tools", tools)
    if use_resume:
        graph.add_node("route", route)
        graph.add_node("plan_card", plan_card)
        graph.add_node("resume_flow", resume_flow)
        graph.add_edge(START, "route")
        graph.add_conditional_edges(
            "route", _route_resume,
            {"resume_flow": "resume_flow", "agent": "agent", "end": END})
        graph.add_conditional_edges(
            "resume_flow", _after_resume,
            {"resume_flow": "resume_flow", "agent": "agent", "end": END})
    else:
        graph.add_edge(START, "agent")
    if use_resume:
        def after_personal_agent(state: PersonalState) -> str:
            ended = after_agent(state)
            return "plan_card" if ended == "end" and state.get("plan_write") else ended

        graph.add_conditional_edges(
            "agent", after_personal_agent, {"tools": "tools", "plan_card": "plan_card", "end": END})
        graph.add_edge("plan_card", END)
    else:
        graph.add_conditional_edges("agent", after_agent, {"tools": "tools", "end": END})
    return graph.compile(checkpointer=checkpointer)


async def astream_harness(graph, payload, config):
    async for namespace, mode, chunk in graph.astream(
            payload, config, stream_mode=["custom", "values"], subgraphs=True):
        if mode == "custom" and isinstance(chunk, dict):
            yield chunk
            continue
        if (not namespace and mode == "values" and isinstance(chunk, dict)
                and chunk.get("__interrupt__")):
            yield {"type": "done", "awaiting": "approval"}
