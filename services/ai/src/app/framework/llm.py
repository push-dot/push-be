from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

import httpx

if TYPE_CHECKING:
    from langchain_core.language_models import BaseChatModel
    from langchain_core.messages import BaseMessage
    from langchain_core.outputs import LLMResult
    from pydantic import BaseModel

    from app.config import Config
    from app.domain.plan_levers import PlanLevers
    from app.framework.permit import AiPermit

_CALLBACK: Any = None


def chat_model_for(
    levers: PlanLevers,
    *,
    permit: AiPermit,
    web_search: bool = False,
    streaming: bool = True,
    config: Config,
    cls: type[BaseChatModel] | None = None,
    temperature: float | None = None,
    vision: bool = False,
    max_tokens: int | None = None,
    http_async_client: httpx.AsyncClient | None = None,
) -> BaseChatModel:
    from app.framework.models import chat_model

    model = levers.model
    if web_search and not model.endswith(":online"):
        model += ":online"
    chat = chat_model(
        permit=permit,
        api_key=config.managed_ai_key,
        model=model,
        base_url=config.ai_base_url,
        reasoning=(levers.effort or "").lower(),
        streaming=streaming,
        cls=cls,
        temperature=temperature,
        max_tokens=max_tokens or config.chat_max_output_tokens,
        vision=vision,
        http_async_client=http_async_client,
    )
    extra = getattr(chat, "extra_body", None)
    if model.startswith("anthropic/") and isinstance(extra, dict):
        # OpenRouter automatic caching: Anthropic caches the prompt prefix (system, tools,
        # history), so tool rounds and gate loops resend it at 0.1x input instead of 1x.
        extra["cache_control"] = {"type": "ephemeral"}
    return chat


async def astructured_reply(model: BaseChatModel, schema: type[BaseModel], messages: list[BaseMessage], **invoke: Any) -> tuple[BaseMessage, Any]:
    """Ask for ``schema`` as one tool call; returns ``(raw reply, parsed or None)``.

    Paid plans run Claude with a reasoning effort, and Anthropic rejects a forced
    tool_choice while extended thinking is on. So the schema is offered with
    ``tool_choice="auto"`` and the system prompt asks for exactly one call.
    """
    bound = model.bind_tools([schema], tool_choice="auto")
    reply = await bound.ainvoke(_with_tool_rule(messages, schema), **invoke)
    return reply, parse_structured(reply, schema)


def _with_tool_rule(messages: list[BaseMessage], schema: type[BaseModel]) -> list[BaseMessage]:
    from langchain_core.messages import SystemMessage

    rule = (
        f"답은 반드시 `{schema.__name__}` 도구를 한 번 호출해서 낸다. "
        "도구 밖에 답을 쓰지 않는다."
    )
    out = list(messages)
    if out and isinstance(out[0], SystemMessage) and isinstance(out[0].content, str):
        out[0] = SystemMessage(content=f"{out[0].content}\n\n{rule}")
    else:
        out.insert(0, SystemMessage(content=rule))
    return out


def parse_structured(reply: Any, schema: type[BaseModel]) -> Any:
    """The schema tool call's args, else a JSON object in the text, else None."""
    import json

    from pydantic import ValidationError

    calls = getattr(reply, "tool_calls", None) or []
    named = [call for call in calls if call.get("name") == schema.__name__]
    for call in named or calls[:1]:
        try:
            return schema.model_validate(call.get("args") or {})
        except ValidationError:
            return None
    content = getattr(reply, "content", "")
    if isinstance(content, list):
        content = "".join(
            part.get("text", "") if isinstance(part, dict) else str(part) for part in content)
    text = str(content or "")
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        return schema.model_validate(json.loads(text[start:end + 1]))
    except (ValueError, ValidationError):
        return None


def _call_usage(response: LLMResult) -> dict[str, Any]:
    """What model_cost_micro reads, from one finished call."""
    from app.framework.models import _apply_usage

    found: dict[str, Any] = {}
    for batch in getattr(response, "generations", None) or []:
        for gen in batch or []:
            _apply_usage(getattr(gen, "message", None), found)
    if found.get("input_tokens") is None and found.get("output_tokens") is None:
        output = getattr(response, "llm_output", None) or {}
        usage = output.get("token_usage") or output.get("usage") or {}
        found["input_tokens"] = usage.get("input_tokens") or usage.get("prompt_tokens")
        found["output_tokens"] = usage.get("output_tokens") or usage.get("completion_tokens")
    return {**found, "input_tokens": int(found.get("input_tokens") or 0),
            "output_tokens": int(found.get("output_tokens") or 0)}


def _callback_type() -> type[Any]:
    global _CALLBACK
    if _CALLBACK is not None:
        return _CALLBACK
    from langchain_core.callbacks import AsyncCallbackHandler

    from app.claimctx import LostClaim
    from app.domain.entities.ai_usage import credits_for, model_cost_micro
    from app.domain.errors import DomainError

    class _AiUsageCallback(AsyncCallbackHandler):
        def __init__(self, store: Any, user_id: UUID | None, job_id: UUID | str | None, reservation_id: UUID | str | None, generation: int | None = None,
                     release_on_error: bool = True, *, model: str, turn: dict[str, Any] | None = None, late: Callable[[str, str, dict[str, Any]], Awaitable[object]] | None = None) -> None:
            super().__init__()
            # A turn's calls all write its one row; `turn` holds what they used so far in this try.
            self.turn = turn
            # Books one call of a turn whose job closed before the call ended.
            self.late = late
            self.model = model
            self.store = store
            self.user_id = user_id
            self.job_id = job_id
            self.reservation_id = reservation_id
            # The generation this attempt reserved. A retry of the same row bumps it,
            # and release matches only this value.
            self.generation = generation
            # False when the reservation outlives one call (a turn whose subagent calls may
            # fail): its owner settles or releases it, so one failed call must not free it.
            self.release_on_error = release_on_error
            self._runs: dict[UUID, str] = {}

        async def _finish(self, run_id: UUID, status: str) -> bool:
            if run_id in self._runs:
                return False
            self._runs[run_id] = status
            return self.store is not None

        async def _release(self) -> None:
            try:
                await self.store.release(self.reservation_id, self.generation)
            except Exception:
                logging.getLogger(__name__).exception(
                    "usage release failed id=%s", self.reservation_id
                )

        async def _fail(self, error: BaseException) -> None:
            from app.framework.provider_failure import category_of, provider_request_id

            cause = category_of(error)
            request_id = provider_request_id(error)
            try:
                if self.reservation_id is not None:
                    fail = getattr(self.store, "fail", None)
                    if fail is None:
                        await self._release()
                        return
                    await fail(self.reservation_id, cause, request_id, self.generation)
                elif self.user_id is not None:
                    record_failure = getattr(self.store, "record_failure", None)
                    if record_failure is not None:
                        await record_failure(
                            self.user_id, self.model, cause, request_id)
            except Exception:
                logging.getLogger(__name__).exception(
                    "usage failure record failed id=%s", self.reservation_id
                )

        async def on_llm_end(self, response: LLMResult, *, run_id: UUID, **kwargs: Any) -> None:
            if not await self._finish(run_id, "settled") or self.reservation_id is None:
                return
            usage = _call_usage(response)
            try:
                await self._book(usage)
            except LostClaim:
                # Released here because the fit judge never settles after the call; gate paths still raise from their own settle.
                await self._release()
                if self.late is not None:
                    await self._book_late(response, usage, run_id)
                return
            except Exception as exc:
                from app.db import is_pool_closed_error

                if is_pool_closed_error(exc):
                    logging.getLogger(__name__).warning(
                        "usage settle skipped: database pool closed id=%s "
                        "(reservation remains for reconciliation)",
                        self.reservation_id,
                    )
                    return
                logging.getLogger(__name__).exception(
                    "usage settle failed id=%s", self.reservation_id
                )

        async def _book(self, usage: dict[str, Any]) -> None:
            cost = model_cost_micro(self.model, usage)
            if self.turn is None:
                await self.store.settle(
                    self.reservation_id, usage["input_tokens"], usage["output_tokens"],
                    credits_for(cost), self.generation)
                return
            # Calls side by side: each adds and writes before the next, so the last write has them all.
            async with self.turn.setdefault("write_lock", asyncio.Lock()):
                booked = self.turn.setdefault("booked", {"input_tokens": 0, "output_tokens": 0, "cost": 0})
                booked["input_tokens"] += usage["input_tokens"]
                booked["output_tokens"] += usage["output_tokens"]
                booked["cost"] += cost
                await self.store.settle(
                    self.reservation_id, booked["input_tokens"], booked["output_tokens"],
                    credits_for(booked["cost"]), self.generation)

        async def _book_late(self, response: LLMResult, usage: dict[str, Any], run_id: UUID) -> None:
            ids = [
                request_id
                for batch in getattr(response, "generations", None) or []
                for gen in batch or []
                for request_id in (getattr(getattr(gen, "message", None), "response_metadata", None) or {}).get(
                    "request_ids", [])
            ]
            try:
                await cast("Callable[..., Awaitable[object]]", self.late)(str(ids[0] if ids else run_id), self.model, usage)
            except Exception:
                logging.getLogger(__name__).exception("late usage not booked id=%s", self.reservation_id)

        async def on_llm_error(self, error: BaseException, *, run_id: UUID, **kwargs: Any) -> None:
            if not await self._finish(run_id, "failed") or not self.release_on_error:
                return
            # A DomainError (no agreement) is ours: nothing was sent, so the provider did not fail.
            if isinstance(error, DomainError) or not isinstance(error, Exception):
                await self._release()
                return
            await self._fail(error)

    _CALLBACK = _AiUsageCallback
    return _CALLBACK


class AiUsageCallback:
    def __new__(cls, store: Any, user_id: UUID | None, job_id: UUID | str | None, reservation_id: UUID | str | None, generation: int | None = None,
                release_on_error: bool = True, *, model: str, turn: dict[str, Any] | None = None, late: Callable[[str, str, dict[str, Any]], Awaitable[object]] | None = None) -> Any:
        return _callback_type()(
            store, user_id, job_id, reservation_id, generation, release_on_error, model=model,
            turn=turn, late=late)
