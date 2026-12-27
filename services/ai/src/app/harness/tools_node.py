"""The tools node: the open calls of the last answer."""
from __future__ import annotations

import json
import logging
from typing import TYPE_CHECKING, Any, NamedTuple, cast

from langchain_core.messages import ToolMessage
from langgraph.types import Command, interrupt
from pydantic import ValidationError

from app.domain.access_mode import AccessMode
from app.framework.log_event import TOOL_HELD, log_event
from app.framework.untrusted import as_data
from app.harness import rejection
from app.harness.approval import (
    APPROVE_ALWAYS,
    APPROVING,
    card_unsent,
    create_tool_approval,
    remember_site,
    site_granted,
    user_supplied,
)
from app.harness.card_rows import MissingItem
from app.harness.graph_deps import GraphDeps
from app.harness.policy import (
    Exposure,
    Origin,
    Tier,
    outbound_guard,
    standing_options,
)
from app.harness.read_batch import _callable, _read_batch, _run_reads
from app.harness.sources import note_tool
from app.harness.status import job_of, tool_status, waiting, waiting_text, working
from app.harness.tool_events import _open_calls, _parts, _tool_command, _tool_event, _utc_now
from app.harness.tools import call_retrying, emit, write_done
from app.harness.turn import _CAP, _dictated
from app.harness.turn_context import _call_key, _context, upload_refused
from app.harness.turn_notes import _ANSWER_FIRST, _CAP_NOTE, _REPEAT_NOTE
from app.harness.write_gate import (
    _after_card,
    _audit_intent,
    _audit_refusal,
    _blocked_write,
    _exposure,
    _given_text,
    _loop_guard_card,
    _origin,
    _placeholders,
    _result_text,
    _seen_text,
    _ungrounded_write,
    write_needs_approval,
)

if TYPE_CHECKING:
    from app.harness.graph import HarnessState
    from app.harness.tools import ToolContext


def _declined(state: HarnessState, name: str, summary: str, tier: str, call_id: str,
              used: int) -> Command[Any]:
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


class One(NamedTuple):
    """The first open call of the answer, with what every step needs of it."""
    tool: Any
    args: Any
    call_id: str
    summary: str
    tier: str
    meta: dict[str, Any]
    used: int
    mode: AccessMode
    origin: Origin


class Memo(NamedTuple):
    """The read calls of this turn: this call's key, how often each ran and what the first returned."""
    key: str | None
    seen: dict[str, Any]
    cache: dict[str, Any]


class Hold(NamedTuple):
    """Whether the call waits for the user, and what that was decided on."""
    asks: bool
    ungrounded: list[str]
    page: dict[str, Any]
    exposure: Exposure


def _past_the_limits(state: HarnessState, pending: list[Any], used: int) -> Command[Any] | None:
    """The answer to every open call of a turn that may run nothing more."""
    if used >= _CAP:
        # One step answers every remaining call, so the cap cannot exhaust the recursion limit.
        return _tool_command(state, [
            ToolMessage(content=_CAP_NOTE, tool_call_id=_parts(call)[2]) for call in pending
        ], {_parts(call)[2] for call in pending})
    if int(state.get("declines") or 0) >= rejection.MAX_DECLINES:
        return _tool_command(state, [
            ToolMessage(content=rejection.STOP_NOTE, tool_call_id=_parts(call)[2]) for call in pending
        ], {_parts(call)[2] for call in pending})
    return None


def _parse(
    deps: GraphDeps, state: HarnessState, pending: Any, used: int, mode: AccessMode
) -> One | Command[Any]:
    name, raw_args, call_id = _parts(pending)
    tool = _callable(deps, state, name)
    bound = deps.structured.get(name)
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
    return One(tool, args, call_id, summary, tier, meta, used, mode, _origin(state))


async def _refused(deps: GraphDeps, state: HarnessState, one: One) -> Command[Any] | None:
    """A write that may not run at all."""
    tool, args, call_id, summary, tier, meta, used, mode, _source = one
    tool_tier = (meta or {}).get("tier")
    if tool.name == "start_document" and upload_refused(state.get("messages") or []):
        # No card and no failed line: the person first hears why the file stays as it is.
        held = {"error": "ANSWER_FIRST", "message": _ANSWER_FIRST}
        return _tool_command(
            state,
            [ToolMessage(content=json.dumps(held, ensure_ascii=False), tool_call_id=call_id)],
            {call_id},
            tool_calls_used=used + 1,
        )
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
    if mode is AccessMode.READ_ONLY and tool_tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE):
        blocked = {"error": "READ_ONLY", "message": "읽기 전용 모드라 실행하지 않았어요."}
        await _audit_refusal(deps.db, state, tool.name, args, "READ_ONLY")
        return _blocked_write(state, tool.name, summary, tier, call_id, used, blocked)
    if tool_tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE):
        sensitive = outbound_guard(tool.name, args)
        if sensitive:
            blocked = {"error": "SENSITIVE_VALUE_BLOCKED", "kinds": sensitive}
            await _audit_refusal(deps.db, state, tool.name, args, "SENSITIVE_VALUE_BLOCKED")
            return _blocked_write(state, tool.name, summary, tier, call_id, used, blocked)
    return None


async def _repeated(
    deps: GraphDeps, state: HarnessState, one: One, memo: Memo
) -> Command[Any] | None:
    """A read asked for before: the first result again, or at the third time the loop guard."""
    tool, args, call_id, summary, tier, _meta, used, _mode, _source = one
    read_key, seen, cache = memo
    if read_key is not None:
        count = int(seen.get(read_key, 0))
        if count >= 2:
            seen[read_key] = count + 1
            answer = {"notice": _REPEAT_NOTE}
            emit(_tool_event(tool.name, "err", summary, tier, answer))
            if count == 2:
                await _audit_refusal(deps.db, state, tool.name, args, "REPEATED_CALL")
                await _loop_guard_card(deps.db, state)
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
    return None


async def _hold(deps: GraphDeps, state: HarnessState, one: One, exposure: Exposure) -> Hold:
    tool, args, _call_id, _summary, tier, meta, _used, mode, origin = one
    page = {}
    if meta["tier"] is Tier.EXTERNAL_READ:
        thread = state.get("conversation_id")
        page = {
            "supplied": await user_supplied(deps.db, thread, state.get("user_id"), args.url),
            "granted": await site_granted(deps.db, thread, args.url),
        }
    dictated = meta["tier"] is Tier.EXTERNAL_READ and _dictated(
        args.url, exposure, _seen_text(state), page["granted"])
    quick = state.get("quick_start")
    asks = write_needs_approval(
        mode, meta["tier"], quick, tool.name, **page, exposure=exposure, dictated=dictated,
        origin=origin)
    ungrounded = _ungrounded_write(state, tool, args)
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
            mode, meta["tier"], quick, tool.name, **cast("dict[str, Any]", page), origin=origin)
    ):
        logging.getLogger(__name__).warning(
            "tool %s held for the user: untrusted text in the thread (%s)",
            tool.name,
            exposure,
        )
    return Hold(asks, ungrounded, page, exposure)


async def _ask_user(deps: GraphDeps, state: HarnessState, one: One, hold: Hold) -> Command[Any] | bool:
    """True after the user approved a card, False when the call asks for none."""
    tool, args, call_id, summary, tier, meta, used, mode, origin = one
    tool_tier = (meta or {}).get("tier")
    asks, exposure = hold.asks, hold.exposure
    approved = False
    if asks and meta["approval_kind"] != "DOCUMENT_EDIT":
        if tool.name in (state.get("declined_tools") or []):
            return _declined(state, tool.name, summary, tier, call_id, used)
        if tool.name == "open_code_session":
            from app.harness.personal.code_session import code_refusal

            # No card for a session that cannot open. After a tap the tool checks again itself.
            refused = await code_refusal(
                deps.db,
                str(state.get("user_id")),
                str(state.get("conversation_id")),
                str(job_of(state)),
            )
            if refused is not None:
                return _blocked_write(state, tool.name, summary, tier, call_id, used, refused)
        if tool.name == "apply_to_posting":
            from app.harness.personal.apply_deadline import apply_refusal

            # No card for an application core would refuse. After a tap core checks again.
            refused = await apply_refusal(
                deps.db, str(state.get("user_id")), getattr(args, "posting_id", None)
            )
            if refused is not None:
                return _blocked_write(state, tool.name, summary, tier, call_id, used, refused)
        try:
            event, created = await create_tool_approval(
                deps.db,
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
        if created or await card_unsent(deps.db, event["id"]):
            asked = deps.labels.get(tool.name)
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
            await remember_site(deps.db, state.get("conversation_id"), args.url)
    return approved


async def _run_one(deps: GraphDeps, state: HarnessState, one: One, hold: Hold, memo: Memo,
                   approved: bool) -> Command[Any]:
    tool, args, call_id, summary, tier, meta, used, mode, _source = one
    tool_tier = (meta or {}).get("tier")
    exposure, page = hold.exposure, hold.page
    ctx = _context(deps, state, call_id, mode, exposure, page.get("supplied"))
    ctx.approved = approved
    working(tool_status(tool.name))
    started = _utc_now()
    emit(_tool_event(tool.name, "run", summary, tier, started_at=started))
    if tool_tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE) and deps.db is not None:
        try:
            await _audit_intent(deps.db, state, tool.name, args)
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
    return await _answer(deps, state, one, memo, ctx, result, ok, retried, started)


async def _answer(deps: GraphDeps, state: HarnessState, one: One, memo: Memo, ctx: ToolContext, result: Any, ok: bool,
                  retried: bool, started: str) -> Command[Any]:
    """The events of a call that ran, and what the model reads of it."""
    tool, args, call_id, summary, tier, meta, used, _mode, _source = one
    tool_tier = (meta or {}).get("tier")
    read_key, seen, cache = memo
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
            tool.name, args, result, user_id=str(state.get("user_id") or ""), db=deps.db)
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


async def tools(deps: GraphDeps, state: HarnessState) -> Command[Any]:
    pending = _open_calls(state)
    used = int(state.get("tool_calls_used") or 0)
    if (answered := _past_the_limits(state, pending, used)) is not None:
        return answered
    mode = AccessMode(state.get("access_mode") or AccessMode.AUTO)
    batch = _read_batch(deps, state, pending, _CAP - used, mode)
    if len(batch) > 1:
        return await _run_reads(deps, state, batch, used, mode)
    one = _parse(deps, state, pending[0], used, mode)
    if isinstance(one, Command):
        return one
    if (answered := await _refused(deps, state, one)) is not None:
        return answered
    exposure = _exposure(state, deps.tools_by_name)
    memo = Memo(
        _call_key(one.tool.name, one.args)
        if one.meta["tier"] in (Tier.READ, Tier.EXTERNAL_READ)
        else None,
        dict(state.get("tool_seen") or {}),
        dict(state.get("tool_cache") or {}),
    )
    if (answered := await _repeated(deps, state, one, memo)) is not None:
        return answered
    hold = await _hold(deps, state, one, exposure)
    approved = await _ask_user(deps, state, one, hold)
    if isinstance(approved, Command):
        return approved
    return await _run_one(deps, state, one, hold, memo, approved)
