from __future__ import annotations

import asyncio
import logging
from typing import Any, Final

from langchain_core.messages import AIMessage
from langchain_core.tools import StructuredTool

from app.domain import entities as ent
from app.domain.errors import DomainError, provider_error
from app.domain.plan_levers import PlanLevers, provider_for
from app.framework.llm import AiUsageCallback, astructured_reply, chat_model_for
from app.framework.models import _apply_usage
from app.framework.permit import AiPermit
from app.framework.provider_failure import provider_failure
from app.framework.tasks import spawn
from app.harness.evidence_loop import stats
from app.harness.tools import to_structured_tool

log = logging.getLogger(__name__)


def stub_reply(text: str) -> str:
    return "(로컬 스텁) 메시지를 받았어요."

# Whole-call ceiling; long reasoning drafts can stream for minutes but never forever.
_CALL_TIMEOUT_SECONDS: Final = 180


def _for_model(tool):
    return tool if isinstance(tool, StructuredTool) else to_structured_tool(tool)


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


class StubModel:
    def __init__(self, text: str):
        self.text = text

    def bind_tools(self, tools, **kwargs):
        return self

    async def ainvoke(self, messages, **kwargs):
        return AIMessage(content=stub_reply(self.text))


class GateModel:
    """Tool-calling chat model behind AIGate. One credit reservation per turn."""

    tier: str = "main"
    # The model of the latest request: the price table's key when its cost is missing.
    asked: str = ""

    def __init__(self, gate, user_id, ai: ent.AiOptions, job_id, turn: dict,
                 tools=(), cls=None, http_async_client=None):
        self.gate = gate
        self.user_id = user_id
        self.ai = ai
        self.job_id = job_id
        self.turn = turn
        self.tools = list(tools)
        self.cls = cls
        self.http_async_client = http_async_client

    def bind_tools(self, tools, **kwargs):
        return GateModel(self.gate, self.user_id, self.ai, self.job_id, self.turn,
                         tools, self.cls, self.http_async_client)

    def permit(self) -> AiPermit:
        return AiPermit(getattr(getattr(self.gate, "db", None), "q", None), self.user_id)

    async def _hold(self, messages, ai: ent.AiOptions) -> None:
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
                self.turn["usage_id"] = getattr(hold, "id", hold)
                self.turn["usage_generation"] = getattr(hold, "generation", None)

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
        own = set(provider_for(self.ai.model)["only"])
        return fallback if set(provider_for(fallback)["only"]) <= own else self.ai.model

    async def _open(self, messages, *, tools: bool = True, hold: bool = True,
                    model: str | None = None):
        if hold:
            await self._hold(messages, self.ai)
        config = self._config()
        model = model or self.ai.model
        web = bool(self.ai.web_search)
        self.asked = model
        lc = chat_model_for(
            PlanLevers(model, self.ai.effort, "", "", "", 0), permit=self.permit(),
            web_search=web, streaming=True, config=config, cls=self.cls,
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
                model=model)
        bind = tools and self.tools
        runnable = lc.bind_tools([_for_model(tool) for tool in self.tools]) if bind else lc
        invoke = {"config": {"callbacks": [callback]}} if callback is not None else {}
        return runnable, invoke

    def _add_usage(self, reply, model: str | None = None) -> None:
        usage: dict = {}
        _apply_usage(reply, usage)
        self.turn["spent"] = self.turn.get("spent", 0) + ent.model_cost_micro(model or self.asked or self.ai.model, usage)
        self.turn["input_tokens"] = self.turn.get("input_tokens", 0) + usage.get("input_tokens", 0)
        added = usage.get("output_tokens", 0)
        self.turn["output_tokens"] = self.turn.get("output_tokens", 0) + added
        stats.record(self.turn, self.tier, usage.get("input_tokens", 0), added)

    async def _call(self, runnable, messages, invoke, *, retry=None):
        try:
            async with asyncio.timeout(_CALL_TIMEOUT_SECONDS):
                return await runnable.ainvoke(messages, **invoke)
        except DomainError:
            raise
        except Exception as err:
            if retry is not None and _worth_fallback(err):
                return await retry()
            raise provider_failure(err, self.ai.provider, self.ai.model) from None

    async def _on_fallback(self, messages, *, tools: bool = True):
        """One retry after a silent first chunk (see _fallback_model); billed on the answering model."""
        model = self._fallback_model()
        self.turn["model"] = model
        return await self._open(messages, tools=tools, model=model)

    async def ainvoke(self, messages, **kwargs):
        runnable, invoke = await self._open(messages)

        async def retry():
            again, again_invoke = await self._on_fallback(messages)
            return await self._call(again, messages, again_invoke)

        reply = await self._call(runnable, messages, invoke, retry=retry)
        self._add_usage(reply)
        return reply

    async def astructured(self, schema, messages):
        """Structured output on the turn model; usage joins the turn's reservation."""
        runnable, invoke = await self._open(messages, tools=False)
        try:
            async with asyncio.timeout(_CALL_TIMEOUT_SECONDS):
                raw, parsed = await astructured_reply(runnable, schema, messages, **invoke)
        except DomainError:
            raise
        except Exception as err:
            if not _worth_fallback(err):
                raise provider_failure(err, self.ai.provider, self.ai.model) from None
            runnable, invoke = await self._on_fallback(messages, tools=False)
            try:
                async with asyncio.timeout(_CALL_TIMEOUT_SECONDS):
                    raw, parsed = await astructured_reply(runnable, schema, messages, **invoke)
            except DomainError:
                raise
            except Exception as again:
                raise provider_failure(again, self.ai.provider, self.ai.model) from None
        self._add_usage(raw)
        if parsed is None:
            raise provider_error("AI provider returned an unreadable answer")
        return parsed

    async def astream(self, messages, **kwargs):
        model_name = None
        for attempt in (0, 1):
            runnable, invoke = await self._open(messages, model=model_name)
            stream = getattr(runnable, "astream", None)
            if stream is None:
                reply = await self._call(runnable, messages, invoke)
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
                        sent = True
                        yield chunk
            except DomainError:
                raise
            except Exception as err:
                if attempt == 0 and not sent and _worth_fallback(err):
                    model_name = self._fallback_model()
                    # The retry is billed on the model that actually answers it.
                    self.turn["model"] = model_name
                    continue
                raise provider_failure(err, self.ai.provider, self.ai.model) from None
            if last is not None:
                self._add_usage(last)
            return


async def settle_turn(gate, turn: dict, ok: bool) -> None:
    if turn.get("unreported") and hasattr(gate, "charge_unreported"):
        # OpenRouter knows the cost of a request that was cut a few seconds later; the turn does not wait for it.
        spawn(gate.charge_unreported(turn), name="ai.charge_unreported")
    usage_id = turn.get("usage_id")
    if usage_id is None:
        return
    generation = turn.get("usage_generation")
    # Tokens already spent are billed even when the turn fails; otherwise failures are free runs.
    if ok or turn.get("input_tokens", 0) or turn.get("output_tokens", 0):
        await gate._settle(usage_id, turn.get("model") or "",
                           turn.get("input_tokens", 0), turn.get("output_tokens", 0),
                           generation, cost=turn.get("spent", 0))
    else:
        await gate._release(usage_id, generation)
