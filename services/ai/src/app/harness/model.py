from __future__ import annotations

import asyncio
import copy
import json
import logging
import random
import weakref
from collections.abc import AsyncIterator, Sequence
from functools import partial
from typing import Any, Final, cast
from uuid import UUID

import httpx
from langchain_core.messages import AIMessage
from langchain_core.tools import StructuredTool
from langchain_core.utils.function_calling import convert_to_openai_tool

from app.claimctx import LostClaim
from app.domain import entities as ent
from app.domain.errors import INSUFFICIENT_CREDITS, DomainError, provider_error
from app.domain.plan_levers import PlanLevers, provider_for
from app.framework.llm import AiUsageCallback, astructured_reply, chat_model_for
from app.framework.models import _apply_usage, takes_tool_json
from app.framework.permit import AiPermit
from app.framework.provider_failure import is_busy, provider_failure
from app.framework.tasks import spawn
from app.framework.turn_times import mark
from app.harness.evidence_loop import stats
from app.harness.tools import to_structured_tool
from app.queue.backoff import _retry_after

log = logging.getLogger(__name__)


def stub_reply(text: str) -> str:
    return "(로컬 스텁) 메시지를 받았어요."

# Whole-call ceiling; long reasoning drafts can stream for minutes but never forever.
_CALL_TIMEOUT_SECONDS: Final = 180
# The first piece is given 60s. The waits of one call share half of that.
BUSY_WAIT_S: Final = 30.0
_BUSY_BANDS: Final[tuple[tuple[float, float], ...]] = ((1.0, 3.0), (2.0, 6.0), (4.0, 10.0))
_sleep = asyncio.sleep
_uniform = random.uniform


# The one call that ends a turn whose credits ran out: enough for three sentences and the thinking Claude cannot skip.
CLOSING_MAX_TOKENS: Final = 1200
# What must be left for a DeepSeek call when the credits do not reach its worst case: 99 of 100 calls that follow the
# first one of a turn took less (144 measured on 2026-12-23). core-api credit-multiplier.ts has the floor for the start.
CALL_FLOOR_MICRO: Final = 2_500
_TOOL_TOKENS: dict[str, int] = {}
# The tools do not change while the process runs, and formatting them again for every call costs processor time.
_MADE: weakref.WeakKeyDictionary[Any, StructuredTool] = weakref.WeakKeyDictionary()
_TOOL_LISTS: dict[tuple[tuple[str, int], ...], tuple[tuple[Any, ...], list[dict[str, Any]]]] = {}
_TOOL_LISTS_KEPT: Final = 64


def _text_tokens(text: str) -> int:
    """At least what the tokenizers of the plan models count: Hangul up to one token a character, Latin about 1/3."""
    wide = sum(1 for char in text if ord(char) > 127)
    return wide + (len(text) - wide) // 3 + 1


def _message_tokens(message: Any) -> int:
    content = getattr(message, "content", "")
    if isinstance(content, list):
        content = "".join(str(part.get("text", "")) if isinstance(part, dict) else str(part) for part in content)
    return _text_tokens(str(content)) + _text_tokens(str(getattr(message, "tool_calls", None) or ""))


def _tool_tokens(tool: Any) -> int:
    name = str(getattr(tool, "name", ""))
    if name not in _TOOL_TOKENS:
        schema = _for_model(tool).tool_call_schema
        schema = schema if isinstance(schema, dict) else cast("Any", schema).model_json_schema()
        _TOOL_TOKENS[name] = _text_tokens(str(getattr(tool, "description", "")) + json.dumps(schema, ensure_ascii=False))
    return _TOOL_TOKENS[name]


def _for_model(tool: Any) -> StructuredTool:
    if isinstance(tool, StructuredTool):
        return tool
    try:
        made = _MADE.get(tool)
        if made is None:
            # From a copy: the made tool holds its source, and holding the key itself would keep the entry for ever.
            made = _MADE[tool] = to_structured_tool(copy.copy(tool))
    except TypeError:  # cannot be a key
        return to_structured_tool(tool)
    return made


def _tools_json(tools: Sequence[Any]) -> list[dict[str, Any]]:
    """The tools as a request carries them. The list is shared between calls, so nobody changes it."""
    key = tuple((str(getattr(tool, "name", "")), id(tool)) for tool in tools)
    entry = _TOOL_LISTS.pop(key, None)
    if entry is None:
        # The tools are kept with the list, so that no other object gets one of their ids.
        entry = (tuple(tools), [convert_to_openai_tool(_for_model(tool)) for tool in tools])
        if len(_TOOL_LISTS) >= _TOOL_LISTS_KEPT:
            del _TOOL_LISTS[next(iter(_TOOL_LISTS))]
    _TOOL_LISTS[key] = entry  # the last used is the last to go
    return entry[1]


def _bound(lc: Any, tools: Sequence[Any]) -> Any:
    if takes_tool_json(lc):
        return lc.bind(tools=_tools_json(tools))
    return lc.bind_tools([_for_model(tool) for tool in tools])


def _is_first_chunk_timeout(err: BaseException) -> bool:
    """langchain-openai's 120 s first-chunk timeout (chunks_received=0), not a mid-stream stall."""
    if getattr(err, "chunks_received", None) != 0:
        return False
    try:
        from langchain_openai import StreamChunkTimeoutError
    except ImportError:
        # Minimal installs without the langchain extra still name the provider error.
        return type(err).__name__ == "StreamChunkTimeoutError"
    return isinstance(err, StreamChunkTimeoutError)


def _worth_fallback(err: BaseException) -> bool:
    """Silent first chunk, or provider 429/5xx: one retry (GateModel._fallback_model)."""
    from app.framework.provider_failure import _status_of

    return _is_first_chunk_timeout(err) or _status_of(err) in (429, 502, 503, 504)


def _wait_busy(err: BaseException, waited: float) -> float | None:
    """Seconds to wait before the same call tries again, or None when the 30s budget is spent.

    Retry-After is used as given (at least half a second). A value longer than the time left is not
    clamped: the call fails, and the queue decides. With no header the wait grows across tries.
    """
    remaining = BUSY_WAIT_S - waited
    if remaining <= 0:
        return None
    after = _retry_after(err)
    if after is not None:
        delay = max(0.5, after)
        return None if delay > remaining else delay
    index = 0 if waited <= 0 else 1 if waited <= 3 else 2
    low, high = _BUSY_BANDS[index]
    if low > remaining:
        return None
    return _uniform(low, min(high, remaining))


class StubModel:
    def __init__(self, text: str):
        self.text = text

    def bind_tools(self, tools: Any, **kwargs: Any) -> StubModel:
        return self

    async def ainvoke(self, messages: Any, **kwargs: Any) -> Any:
        return AIMessage(content=stub_reply(self.text))


class GateModel:
    """Tool-calling chat model behind AIGate. One credit reservation per turn."""

    tier: str = "main"
    # Set only on the closing call: its output limit, and the sign that the hold is not raised for it.
    max_tokens: int | None = None
    # The model of the latest request: the price table's key when its cost is missing.
    asked: str = ""

    def __init__(self, gate: Any, user_id: Any, ai: ent.AiOptions, job_id: UUID | str | None, turn: dict[str, Any],
                 tools: Sequence[Any] = (), cls: Any = None, http_async_client: httpx.AsyncClient | None = None):
        self.gate = gate
        self.user_id = user_id
        self.ai = ai
        self.job_id = job_id
        self.turn = turn
        self.tools = list(tools)
        self.cls = cls
        self.http_async_client = http_async_client

    def bind_tools(self, tools: Any, **kwargs: Any) -> GateModel:
        return GateModel(self.gate, self.user_id, self.ai, self.job_id, self.turn,
                         tools, self.cls, self.http_async_client)

    def permit(self) -> AiPermit:
        return AiPermit(getattr(getattr(self.gate, "db", None), "q", None), self.user_id)

    def _least_thinking(self, tools: Sequence[Any] = ()) -> GateModel:
        # The least thinking each model takes: Claude refuses "none", DeepSeek thinks at length on "minimal".
        effort = "MINIMAL" if self.ai.model.startswith("anthropic/") else "NONE"
        model = GateModel(self.gate, self.user_id, self.ai.model_copy(update={"effort": effort}),
                          self.job_id, self.turn, tools, self.cls, self.http_async_client)
        model.max_tokens = self.max_tokens
        return model

    def continuing(self) -> GateModel:
        """The same model and tools with the least thinking, to go on with an answer that was cut."""
        return self._least_thinking(self.tools)

    def closing(self) -> GateModel:
        """The same model without tools for one short last answer; it runs on whatever balance is left."""
        model = self._least_thinking()
        model.max_tokens = CLOSING_MAX_TOKENS
        return model

    async def _cover(self, messages: Any, model: str, tools: Any, config: Any) -> None:
        """Before a call, grow the turn's hold to what it used plus the most its open calls can cost."""
        grow = getattr(self.gate, "raise_hold", None)
        if grow is None or not self.job_id or self.max_tokens is not None:
            return
        tokens = sum(_message_tokens(m) for m in messages) + sum(_tool_tokens(t) for t in tools)
        need = ent.ai_cost_micro_credits("OPENAI", model, tokens, config.chat_max_output_tokens)
        async with self.turn.setdefault("lock", asyncio.Lock()):
            # One entry per task: subagents call at the same time, and a retry replaces its own first try.
            calls = self.turn.setdefault("open_calls", {})
            calls[asyncio.current_task()] = need
            used = ent.credits_for(self.turn.get("spent", 0))
            least = used + CALL_FLOOR_MICRO * len(calls) if model.startswith("deepseek/") else None
            short = await grow(self.job_id, self.turn.get("usage_id"), used + sum(calls.values()), least)
            if short:
                calls.pop(asyncio.current_task(), None)
                raise DomainError(402, INSUFFICIENT_CREDITS, "insufficient credits", {"reason": short})

    async def _hold(self, messages: Any, ai: ent.AiOptions) -> None:
        """The turn's one plan check and one reservation, both under the turn's main model `ai`,
        whichever tier calls first. Parallel first calls (subagents in one gather) share them."""
        async with self.turn.setdefault("lock", asyncio.Lock()):
            if not self.turn.get("checked"):
                await self.gate.check(self.user_id, ai)
                self.turn["checked"] = True
                self.turn["model"] = ai.model
            if "usage_id" not in self.turn:
                text = "".join(str(getattr(message, "content", "")) for message in messages)
                hold = await self.gate._reserve(self.user_id, ai, "", text, self.job_id)
                self.turn["job_id"] = self.job_id
                self.turn["usage_id"] = getattr(hold, "id", hold)
                self.turn["usage_generation"] = getattr(hold, "generation", None)

    def _late(self) -> Any:
        charge = getattr(self.gate, "charge_reported", None)
        if charge is None:
            return None
        return partial(charge, self.user_id, self.job_id, usage_id=self.turn.get("usage_id"),
                       generation=self.turn.get("usage_generation"))

    def _config(self) -> Any:
        if hasattr(self.gate, "_factory_config"):
            return self.gate._factory_config(getattr(self.gate, "chat", None))
        if hasattr(self.gate, "_levers_config"):
            return self.gate._levers_config()
        from app.config import Config
        return Config()

    def _fallback_model(self) -> str:
        """MODEL_FALLBACK only when it stays with the providers of the turn's own model, else that model again.
        The privacy policy names the providers of each plan, so a FREE request never moves to Anthropic."""
        fallback = str(getattr(self._config(), "model_fallback", "") or "")
        if not fallback or fallback == self.ai.model:
            return self.ai.model
        own, other = (set(provider_for(m)["only"] or []) for m in (self.ai.model, fallback))
        return fallback if other and other <= own else self.ai.model  # no known provider: not allowed

    async def _open(self, messages: Any, *, tools: bool = True, hold: bool = True,
                    model: str | None = None) -> tuple[Any, dict[str, Any]]:
        if hold:
            await self._hold(messages, self.ai)
        config = self._config()
        model = model or self.ai.model
        await self._cover(messages, model, self.tools if tools else (), config)
        if hold:
            mark("credits_booked")
        web = bool(self.ai.web_search)
        self.asked = model
        lc = chat_model_for(
            PlanLevers(model, self.ai.effort, "", "", "", 0), permit=self.permit(),
            web_search=web, streaming=True, config=config, cls=self.cls, max_tokens=self.max_tokens,
            http_async_client=self.http_async_client)
        if hasattr(lc, "_unreported"):
            lc._unreported = self.turn.setdefault("unreported", {})
            self.turn["owner"] = (self.user_id, self.job_id)
        store = getattr(self.gate, "usage", None)
        callback = None
        if store is not None and self.turn.get("usage_id") is not None:
            callback = AiUsageCallback(
                store, self.user_id, self.job_id,
                self.turn["usage_id"], self.turn.get("usage_generation"), release_on_error=False,
                model=model, turn=self.turn, late=self._late())
        bind = tools and self.tools
        runnable = _bound(lc, self.tools) if bind else lc
        invoke = {"config": {"callbacks": [callback]}} if callback is not None else {}
        return runnable, invoke

    def _add_usage(self, reply: Any, model: str | None = None) -> None:
        self.turn.get("open_calls", {}).pop(asyncio.current_task(), None)
        usage: dict[str, Any] = {}
        _apply_usage(reply, usage)
        self.turn["spent"] = self.turn.get("spent", 0) + ent.model_cost_micro(model or self.asked or self.ai.model, usage)
        self.turn["input_tokens"] = self.turn.get("input_tokens", 0) + usage.get("input_tokens", 0)
        added = usage.get("output_tokens", 0)
        self.turn["output_tokens"] = self.turn.get("output_tokens", 0) + added
        stats.record(self.turn, self.tier, usage.get("input_tokens", 0), added)

    async def _call(self, runnable: Any, messages: Any, invoke: dict[str, Any]) -> Any:
        """One attempt. ainvoke, astream and astructured wait and fall back around it."""
        try:
            async with asyncio.timeout(_CALL_TIMEOUT_SECONDS):
                return await runnable.ainvoke(messages, **invoke)
        except DomainError:
            raise
        except Exception as err:
            raise provider_failure(err, self.ai.provider, self.ai.model) from None

    def _name_turn(self, model: str) -> None:
        """The turn's model, for its usage row and statistics, is the main tier's: a helper's is not."""
        if self.tier == "main":
            self.turn["model"] = model

    async def _again(self, err: BaseException, waited: float, fallback_used: bool, model_name: str | None, *,
                     sent: bool) -> tuple[float, bool, str | None]:
        """The next try: a busy wait on the same model, or the one immediate fallback. Else the failure.

        A busy wait uses the time, so a later 5xx does not get the fallback as well.
        """
        if not sent and is_busy(err):
            delay = _wait_busy(err, waited)
            if delay is not None:
                if self.tier == "main":
                    from app.harness.status import BUSY, working
                    working(BUSY)
                await _sleep(delay)
                return waited + delay, fallback_used, model_name
        elif not sent and not fallback_used and waited <= 0 and _worth_fallback(err):
            # The retry is billed on the model that actually answers it.
            chosen = self._fallback_model()
            self._name_turn(chosen)
            return waited, True, chosen
        raise provider_failure(err, self.ai.provider, self.ai.model) from None

    async def ainvoke(self, messages: Any, **kwargs: Any) -> Any:
        model_name: str | None = None
        waited = 0.0
        fallback_used = False
        while True:
            runnable, invoke = await self._open(messages, model=model_name)
            try:
                async with asyncio.timeout(_CALL_TIMEOUT_SECONDS):
                    reply = await runnable.ainvoke(messages, **invoke)
            except DomainError:
                raise
            except Exception as err:
                waited, fallback_used, model_name = await self._again(
                    err, waited, fallback_used, model_name, sent=False)
                continue
            self._add_usage(reply)
            return reply

    async def astructured(self, schema: Any, messages: Any) -> Any:
        """Structured output on the turn model; usage joins the turn's reservation."""
        model_name: str | None = None
        waited = 0.0
        fallback_used = False
        while True:
            runnable, invoke = await self._open(messages, tools=False, model=model_name)
            try:
                async with asyncio.timeout(_CALL_TIMEOUT_SECONDS):
                    raw, parsed = await astructured_reply(runnable, schema, messages, **invoke)
            except DomainError:
                raise
            except Exception as err:
                waited, fallback_used, model_name = await self._again(
                    err, waited, fallback_used, model_name, sent=False)
                continue
            self._add_usage(raw)
            if parsed is None:
                raise provider_error("AI provider returned an unreadable answer")
            return parsed

    async def astream(self, messages: Any, **kwargs: Any) -> AsyncIterator[Any]:
        model_name: str | None = None
        waited = 0.0
        fallback_used = False
        while True:
            runnable, invoke = await self._open(messages, model=model_name)
            stream = getattr(runnable, "astream", None)
            if stream is None:
                try:
                    async with asyncio.timeout(_CALL_TIMEOUT_SECONDS):
                        reply = await runnable.ainvoke(messages, **invoke)
                except DomainError:
                    raise
                except Exception as err:
                    waited, fallback_used, model_name = await self._again(
                        err, waited, fallback_used, model_name, sent=False)
                    continue
                self._add_usage(reply)
                yield reply
                return
            last = None
            sent = False
            try:
                async with asyncio.timeout(_CALL_TIMEOUT_SECONDS):
                    async for chunk in stream(messages, **invoke):
                        if getattr(chunk, "usage_metadata", None):
                            last = chunk
                        if not sent:
                            mark("first_piece")
                        sent = True
                        yield chunk
            except DomainError:
                raise
            except Exception as err:
                waited, fallback_used, model_name = await self._again(
                    err, waited, fallback_used, model_name, sent=sent)
                continue
            if last is not None:
                self._add_usage(last)
            return


async def settle_turn(gate: Any, turn: dict[str, Any], ok: bool) -> None:
    if turn.get("unreported") and hasattr(gate, "charge_unreported"):
        # OpenRouter knows the cost of a request that was cut a few seconds later; the turn does not wait for it.
        spawn(gate.charge_unreported(turn), name="ai.charge_unreported")
    usage_id = turn.get("usage_id")
    if usage_id is None:
        return
    generation = turn.get("usage_generation")
    # Tokens already spent are billed even when the turn fails; otherwise failures are free runs.
    if ok or turn.get("input_tokens", 0) or turn.get("output_tokens", 0):
        try:
            await gate._settle(usage_id, turn.get("model") or "",
                               turn.get("input_tokens", 0), turn.get("output_tokens", 0),
                               generation, cost=turn.get("spent", 0))
        except LostClaim:
            # Normal after a stop: each call that ended is in the row already.
            logging.getLogger(__name__).info("turn not settled, job closed: job %s", turn.get("job_id"))
    else:
        await gate._release(usage_id, generation)
