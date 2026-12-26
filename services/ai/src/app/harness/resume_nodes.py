"""The nodes of the personal graph around the resume flow: route, the plan card, the flow itself."""
from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import uuid4

from langchain_core.messages import AIMessage
from langchain_core.runnables.config import var_child_runnable_config
from langgraph.config import get_config
from langgraph.graph import END
from langgraph.types import Command

from app.domain.access_mode import AccessMode
from app.framework.models import _content
from app.harness.graph_deps import GraphDeps
from app.harness.memory import memory_update, merge_memory
from app.harness.message_order import provider_order
from app.harness.policy import Exposure, Tier
from app.harness.quick_start_resume import (
    _FLOW_DONE,
    _child_resume,
    _mirror_resume,
    _public_resume,
    _resume_dict,
    _resume_from_attachment,
    _stored_plan,
    _stream_writer,
    leave_flow,
    quick_start_resume,
)
from app.harness.status import job_of, running_job, tool_status, working
from app.harness.tool_events import _tool_event, _utc_now
from app.harness.tools import emit
from app.harness.turn import drop_flow_notes, enter_flow, turn_model
from app.harness.turn_context import _context, _human_text
from app.jsonutil import to_jsonable

if TYPE_CHECKING:
    from langchain_core.runnables import RunnableConfig

    from app.harness.graph import PersonalState


async def open_code_for_tap(deps: GraphDeps, state: PersonalState) -> dict[str, Any]:
    """The Code tap runs open_code_session itself, with the plan on the tapped card as the
    brief: no model call, so no other tool can run."""
    from app.harness.personal.code_session import (
        OpenCodeSessionArgs,
        tap_failure,
        tap_summary,
        titled_brief,
    )

    stored = await _stored_plan(deps.db, state.get("code_tap"))
    title = stored.get("title") or "Code"
    plan = stored.get("brief") or ""
    args = OpenCodeSessionArgs(title=title, prompt=titled_brief(title, plan))
    tool = deps.tools_by_name["open_code_session"]
    summary = deps.structured[tool.name].metadata["summary"](args)
    working(tool_status(tool.name))
    started = _utc_now()
    emit(_tool_event(tool.name, "run", summary, tool.tier.value, started_at=started))
    ctx = _context(deps, state, f"open-code:{job_of(state)}", AccessMode.AUTO, Exposure.NONE)
    result = to_jsonable(await tool.run(ctx, args))
    ok = "error" not in result
    emit(_tool_event(tool.name, "ok" if ok else "err", summary, tool.tier.value, result,
                     started_at=started))
    said = tap_summary(result.get("title") or title, plan) if ok else tap_failure(result.get("error"))
    emit({"token": said})
    return {"messages": [AIMessage(content=said)], "code_request": False}


async def plan_card(deps: GraphDeps, state: PersonalState) -> dict[str, Any]:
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
    await ask_open_code(deps.db, state, plan)
    if reply is None:
        return {"messages": [AIMessage(content=plan)]}
    reply.id = reply.id or uuid4().hex
    return {"messages": [AIMessage(content=plan, id=reply.id)]}


async def route(deps: GraphDeps, state: PersonalState) -> dict[str, Any] | Command[Any]:
    memory = await memory_update(
        list(state.get("messages") or []),
        state.get("summary") or "",
        turn_model.get() or deps.model,
        thread=str(state.get("conversation_id") or "") or None,
    )

    def finish(result: Any) -> Any:
        return merge_memory(memory, result)

    if state.get("code_tap"):
        return finish(Command(update=await open_code_for_tap(deps, state), goto=END))
    if state.get("plan_ask"):
        from app.harness.personal.code_session import _bot_id

        # Code can open only from a bot thread (open_code_session's NOT_BOT_THREAD check).
        if await _bot_id(deps.db, str(state.get("conversation_id"))) is not None:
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
    attached = await _resume_from_attachment(deps.db, state)
    if attached is not None:
        if _resume_dict(state).get("inputs"):
            await drop_flow_notes(deps.db, state.get("conversation_id"))
        return finish(enter_flow("resume_flow", resume=attached))
    from app.domain.quick_starts import quick_start_seed

    started = quick_start_seed(
        state.get("intent"), _human_text(state), state.get("context") or {})
    if started is None:
        return finish({})
    if started["intent"] == "find_postings":
        from app.domain.services import posting_match as matching

        result = await matching.run_quick_match(
            deps.db,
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


async def resume_flow(
    deps: GraphDeps, subgraph: Any, state: PersonalState, config: RunnableConfig
) -> dict[str, Any] | Command[Any]:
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
    await _mirror_resume(deps.db, state.get("conversation_id"), resume)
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
