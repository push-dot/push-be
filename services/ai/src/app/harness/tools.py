from __future__ import annotations

import hashlib
import json
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Annotated, Any, cast
from uuid import UUID

from langchain_core.runnables.config import RunnableConfig, ensure_config, merge_configs
from langchain_core.tools import StructuredTool
from langgraph.config import get_stream_writer
from langgraph.errors import GraphBubbleUp
from pydantic import BaseModel, BeforeValidator

from app.domain.errors import DomainError
from app.domain.sensitive_numbers import mask_sensitive_numbers_in
from app.framework.log_event import TOOL_RETRIED, log_event
from app.harness.core_client import CoreError
from app.harness.policy import Exposure, Tier
from app.jsonutil import to_jsonable

if TYPE_CHECKING:
    from app.harness.core_client import CoreClient

# Models send "" for "no id"; keep that meaning while still rejecting non-UUID text.
OptionalId = Annotated[UUID | None, BeforeValidator(lambda value: value or None)]


# The sentence of packages/contracts/error-codes.json, repeated here because the AI image is built from services/ai
# alone and does not hold that file. tests/test_apply_deadline.py keeps the two the same.
SAID_TO_MODEL = {"POSTING_DEADLINE_PASSED": "지원 기간이 끝났어요."}


@dataclass
class ToolContext:
    user_id: str
    company_id: str | None
    conversation_id: str
    job_id: str
    tool_call_id: str
    db: Any
    core: CoreClient
    access_mode: str = "AUTO"
    inputs: dict[str, Any] = field(default_factory=dict)
    # Whether the user gave this call's URL, when the graph already decided it for the approval.
    supplied: bool | None = None
    exposure: Exposure = Exposure.NONE
    # Every user message of the thread, so a tool can check its output against what the user said.
    user_text: str = ""
    # The conversation's Bot. Memory writes use a company Bot's id; the Push Bot writes
    # public memory.
    bot_id: str | None = None
    bot_kind: str | None = None
    # (name, hash) of guides this thread already read, and full tool results replaced by
    # shorten_tool_results.
    read_guides: frozenset[tuple[str, str]] = frozenset()
    original_results: dict[str, str] = field(default_factory=dict)
    # user_turn / check / briefing / routine. Added last so positional callers keep their slots.
    origin: str = "user_turn"
    # This job's earlier completed calls, keyed by tool name and arguments. A rerun returns one
    # instead of performing the write again.
    stored_results: dict[str, dict[str, Any]] = field(default_factory=dict)
    # The user answered this call's own card with yes. Added last, as above.
    approved: bool = False
    # What this turn gave: its text, context, the bot's posting and the pages read so far.
    turn: dict[str, Any] = field(default_factory=dict)

    @property
    def usage_job_id(self) -> str:
        """The job to bill.

        `job_id` stays the one that opened the gate, which keys the approval and the
        idempotency of a call.
        """
        # status imports emit from this module, so a top-level import would be circular.
        from app.harness.status import job_of

        return job_of({"job_id": self.job_id})


@dataclass(frozen=True)
class HarnessSpec:
    id: str
    prompt: str
    tools: list[ToolSpec]
    # build_graph(agent, tools, after_agent, checkpointer, *, db, core, tools_by_name):
    # the service's own
    # graph around the shared agent and tools nodes. None builds the default one.
    build_graph: Callable[..., Any] | None = None
    # start_flow(payload, conversation) -> the flow this turn opens, or None for plain chat.
    start_flow: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any] | None] | None = None
    # context(state) -> a system line about this conversation, placed after the fixed prompt.
    context: Callable[[dict[str, Any]], str | None] | None = None
    # identity(bot) -> the variable identity/plan block of a personal thread,
    # placed after the fixed prompt.
    identity: Callable[[dict[str, Any] | None], str | None] | None = None


@dataclass(frozen=True)
class ToolSpec:
    name: str
    tier: Tier
    args_model: type[BaseModel]
    run: Callable[[ToolContext, Any], Awaitable[dict[str, Any]]]
    summarize: Callable[[Any], str]
    approval_kind: str = "TOOL_ACTION"
    # display(args, db) -> rows for the approval card. Most tools have none.
    display: Callable[[Any, Any], Awaitable[list[Any]]] | None = None
    # card_args(args) -> the tool_args stored with the approval card, when its keys differ from the
    # model's field names (core binds the request body keys). Defaults to the model dump.
    card_args: Callable[[Any], dict[str, Any]] | None = None
    # card_screenshot(args, db) -> a masked JPEG for the approval card, when the tool has one.
    card_screenshot: Callable[[Any, Any], Awaitable[bytes | None]] | None = None
    # audit(ctx, args, result) -> I-10 browser action row. Runs after the tool,
    # never with its input values.
    audit: Callable[[ToolContext, Any, dict[str, Any]], Awaitable[None]] | None = None


def emit(event: dict[str, Any]) -> None:
    try:
        get_stream_writer()(event)
    except Exception:
        return


def call_key(name: str, args: Any) -> str:
    payload = args.model_dump(mode="json") if hasattr(args, "model_dump") else args
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str)
    return f"{name}:{hashlib.sha256(raw.encode()).hexdigest()}"


_SITE_ACTIONS = frozenset({
    "site_open", "site_click", "site_type", "site_select", "site_upload", "site_submit",
    "site_fill_secret", "fill_form", "submit_form",
})
_SITE_REFUSALS = frozenset({
    "refused", "no_session", "bad_element", "busy", "not_allowed", "click_failed", "changed",
    "file_not_found", "file_not_allowed",
})


def write_done(name: str, result: Any) -> bool | None:
    """Whether a write tool's result says it did it. None: the result cannot tell."""
    if not isinstance(result, dict):
        return True
    if result.get("error"):
        return bool(result["error"] == "ALREADY_OPENED")
    if any(result.get(key) is False for key in ("forgotten", "saved", "submitted", "filled")):
        return False
    if result.get("skipped") is True:
        return False
    if name not in _SITE_ACTIONS:
        return True
    status = result.get("status")
    if status in _SITE_REFUSALS or (name == "site_click" and status == "needs_approval"):
        return False
    # The same result comes back whether the page stopped the action or followed it.
    if status in ("blocked", "left_site") and result.get("submitted") is not True:
        return None
    return True


async def run_tool(tool: ToolSpec, ctx: ToolContext, args: BaseModel) -> tuple[dict[str, Any], bool]:
    """Every failure becomes a result, so no tool call is left without a ToolMessage."""
    write = tool.tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE)
    if write:
        stored = ctx.stored_results.get(call_key(tool.name, args))
        if stored is not None:
            return stored, write_done(tool.name, stored) is True
    try:
        result = to_jsonable(await tool.run(ctx, args))
        if tool.audit is not None:
            try:
                await tool.audit(ctx, args, result)
            except Exception:
                logging.getLogger(__name__).warning(
                    "tool %s audit failed", tool.name, exc_info=True
                )
        result = mask_sensitive_numbers_in(result)
        return result, not write or write_done(tool.name, result) is True
    except GraphBubbleUp:
        raise
    except (CoreError, DomainError) as err:
        said = SAID_TO_MODEL.get(err.code)
        return ({"error": err.code, "message": said} if said else {"error": err.code}), False
    except Exception:
        logging.getLogger(__name__).warning("tool %s failed", tool.name, exc_info=True)
        return {"error": "TOOL_FAILED"}, False


class _ToolDone:
    def __init__(self, result: dict[str, Any], ok: bool):
        self.result = result
        self.ok = ok


def _description(spec: ToolSpec) -> str:
    try:
        text = spec.summarize(cast("BaseModel", None))
    except Exception:
        text = ""
    if isinstance(text, str) and text.strip():
        return text
    return spec.name.replace("_", " ")


def to_structured_tool(spec: ToolSpec) -> StructuredTool:
    async def _run(config: RunnableConfig, **kwargs: Any) -> _ToolDone:
        ctx = config["configurable"]["tool_context"]
        args = spec.args_model.model_validate(kwargs)
        result, ok = await run_tool(spec, ctx, args)
        return _ToolDone(result, ok)

    return StructuredTool.from_function(
        coroutine=_run,
        name=spec.name,
        description=_description(spec),
        args_schema=spec.args_model,
        infer_schema=False,
        metadata={
            "tier": spec.tier,
            "approval_kind": spec.approval_kind,
            "summary": spec.summarize,
        },
    )


async def call_structured(spec: ToolSpec, args: BaseModel, ctx: ToolContext) -> tuple[dict[str, Any], bool]:
    config = merge_configs(ensure_config(), {"configurable": {"tool_context": ctx}})
    done = await to_structured_tool(spec).ainvoke(args.model_dump(mode="json"), config)
    return done.result, done.ok


RETRY_WARNING = "시간이 오래 걸려서 한 번 더 시도했어요"


async def call_retrying(
    spec: ToolSpec,
    args: BaseModel,
    ctx: ToolContext,
) -> tuple[Any, bool, bool]:
    result, ok = await call_structured(spec, args, ctx)
    if ok or spec.tier is not Tier.READ or result.get("error") != "TOOL_FAILED":
        return result, ok, False
    log_event(
        TOOL_RETRIED,
        tool=spec.name,
        user_id=str(ctx.user_id or ""),
        conversation_id=str(ctx.conversation_id or ""),
        attempt=2,
        reason="TOOL_FAILED",
    )
    result, ok = await call_structured(spec, args, ctx)
    return result, ok, True
