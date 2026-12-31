from __future__ import annotations

from collections.abc import AsyncIterator
from functools import lru_cache
from typing import TYPE_CHECKING, Any, Final, cast

import httpx

from app.domain import entities as ent
from app.domain.plan_levers import openrouter_route
from app.framework import model_http, outgoing
from app.framework.flag import use_langchain
from app.framework.permit import AiPermit
from app.framework.prompts import render_messages
from app.framework.turn_times import mark, model_connection

if TYPE_CHECKING:
    from langchain_core.callbacks import BaseCallbackHandler
    from langchain_core.language_models import BaseChatModel
    from langchain_core.messages import BaseMessage
    from langchain_openai import ChatOpenAI

    from app.config import Config
    from app.domain.plan_levers import PlanLevers
    from app.infrastructure.openai_client import OpenAIClient


def openai_compatible(chat: object) -> bool:
    from app.infrastructure.openai_client import OpenAIClient
    return isinstance(chat, OpenAIClient)


# SDK defaults are a 600s timeout and 2 retries; provider errors fail the job without a queue retry.
_TIMEOUT_SECONDS: Final = 60
_MAX_RETRIES: Final = 1


def reported_cost(usage: dict[str, Any], model: str) -> object:
    """The dollars OpenRouter billed for the model's work. A web search adds its own fee to `cost`; users do not pay it."""
    if model.endswith(":online"):
        return (usage.get("cost_details") or {}).get("upstream_inference_cost")
    return usage.get("cost")


def takes_tool_json(chat: Any) -> bool:
    """True for a real chat model, which can be given formatted tools with `bind`. A test model cannot."""
    from langchain_openai import ChatOpenAI

    return isinstance(chat, ChatOpenAI)


@lru_cache(maxsize=1)
def _asking_model() -> type[ChatOpenAI]:
    """ChatOpenAI that asks its permit before each request leaves and keeps the reported cost, which LangChain drops.
    The service only calls models from async code."""
    from langchain_openai import ChatOpenAI
    from pydantic import PrivateAttr

    class ChatOpenAIWithPermit(ChatOpenAI):
        _permit: AiPermit = PrivateAttr()
        # Request id -> model, for each request that started to answer and did not report its usage (GateModel._open).
        _unreported: dict[str, str] | None = PrivateAttr(default=None)
        # Request id -> what of its streamed answer is still held back.
        _streams: dict[str, outgoing.StreamChunks] = PrivateAttr(default_factory=dict)

        def _get_request_payload(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
            """The last step before a request leaves: a new body, the caller's messages stay as they are."""
            body = outgoing.masked_body(super()._get_request_payload(*args, **kwargs))
            if "messages" in body and "response_format" not in body:
                # The SDK walks every argument; these are merged from extra_body into the JSON as they are.
                extra = {**(body.get("extra_body") or {}), "messages": body["messages"]}
                if "tools" in body:
                    extra["tools"] = body.pop("tools")
                body["extra_body"] = extra
                body["messages"] = []
            return body

        def _masked_chunk(self, chunk: dict[str, Any]) -> dict[str, Any]:
            choices = chunk.get("choices")
            if not choices:
                return chunk
            key = str(chunk.get("id"))
            stream = self._streams.setdefault(key, outgoing.StreamChunks())
            first = stream.take(choices[0])
            if choices[0].get("finish_reason"):
                self._streams.pop(key, None)
            return {**chunk, "choices": [first, *choices[1:]]}

        def _keep_cost(self, message: BaseMessage | None, usage: dict[str, Any] | None, request_id: str | None = None) -> None:
            if message is not None and usage:
                if request_id:
                    message.response_metadata["request_ids"] = [request_id]
                # A list, because merging two chunks joins lists and refuses two different numbers.
                message.response_metadata["billed_usd"] = [reported_cost(usage, self.model_name)]

        def _convert_chunk_to_generation_chunk(self, chunk: dict[str, Any], default_chunk_class: type, base_generation_info: dict[str, Any] | None) -> Any:
            made = super()._convert_chunk_to_generation_chunk(self._masked_chunk(chunk), default_chunk_class, base_generation_info)
            usage = chunk.get("usage")
            if self._unreported is not None and (request_id := chunk.get("id")):
                if usage:
                    self._unreported.pop(request_id, None)
                else:
                    self._unreported[request_id] = self.model_name
            self._keep_cost(getattr(made, "message", None), usage, chunk.get("id"))
            return made

        def _create_chat_result(self, response: Any, generation_info: dict[str, Any] | None = None) -> Any:
            result = super()._create_chat_result(response, generation_info)
            from langchain_core.outputs import ChatGeneration

            result.generations = [
                ChatGeneration(message=outgoing.masked_message(made.message), generation_info=made.generation_info)
                for made in result.generations]
            for generation in result.generations:
                request_id = response.get("id") if isinstance(response, dict) else getattr(response, "id", None)
                self._keep_cost(generation.message, (result.llm_output or {}).get("token_usage"), request_id)
            return result

        async def _agenerate(self, *args: Any, **kwargs: Any) -> Any:
            await self._permit.check()
            model_connection(model_http.connection_open())
            return await super()._agenerate(*args, **kwargs)

        async def _astream(self, *args: Any, **kwargs: Any) -> Any:
            await self._permit.check()
            model_connection(model_http.connection_open())
            mark("model_request")
            async for chunk in super()._astream(*args, **kwargs):
                yield chunk

        def _generate(self, *args: Any, **kwargs: Any) -> Any:
            raise RuntimeError("call the model from async code: the permit is asked there")

        def _stream(self, *args: Any, **kwargs: Any) -> Any:
            raise RuntimeError("call the model from async code: the permit is asked there")

    return ChatOpenAIWithPermit


def chat_model(*, permit: AiPermit, api_key: str, model: str, base_url: str,
               reasoning: str = "", headers: dict[str, str] | None = None,
               cls: type[BaseChatModel] | None = None, streaming: bool = True, temperature: float | None = None,
               max_tokens: int = 8192, vision: bool = False,
               http_async_client: httpx.AsyncClient | None = None) -> BaseChatModel:
    """OpenAI-compatible chat model. Tools are not bound to this call."""
    if cls is None and not (api_key or "").strip():
        from app.domain.errors import not_configured
        raise not_configured("managed AI is not configured")
    if not isinstance(permit, AiPermit):
        raise TypeError("name the user this request is made for: permit=AiPermit(db.q, user_id)")
    asking = cls is None
    if asking:
        cls = _asking_model()
    kwargs: dict[str, Any] = {
        "api_key": api_key,
        "model": model,
        "base_url": base_url,
        "streaming": streaming,
        "stream_usage": True,
        "max_tokens": max_tokens,
        "timeout": _TIMEOUT_SECONDS,
        "max_retries": _MAX_RETRIES,
    }
    if temperature is not None:
        kwargs["temperature"] = temperature
    # The same provider pins and web engine as OpenAIClient's raw requests.
    extra_body: dict[str, Any] = (
        openrouter_route(model, vision=True) if vision else openrouter_route(model))
    if reasoning:
        extra_body["reasoning"] = {"effort": reasoning}
    kwargs["extra_body"] = extra_body
    if headers:
        kwargs["default_headers"] = headers
    if http_async_client is None and asking:
        http_async_client = model_http.shared_client(_TIMEOUT_SECONDS)
    if http_async_client is not None:
        kwargs["http_async_client"] = http_async_client
    chat = cast("Any", cls)(**kwargs)
    if asking:
        chat._permit = permit
    return chat


def _content(message: BaseMessage) -> str:
    content = getattr(message, "content", "")
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict):
                parts.append(part.get("text", ""))
            else:
                parts.append(str(part))
        return "".join(parts)
    return content or ""


def _apply_usage(message: object, usage: dict[str, Any]) -> None:
    meta = getattr(message, "usage_metadata", None) or {}
    if meta:
        if meta.get("input_tokens") is not None:
            usage["input_tokens"] = meta["input_tokens"]
        elif meta.get("prompt_tokens") is not None:
            usage["input_tokens"] = meta["prompt_tokens"]
        if meta.get("output_tokens") is not None:
            usage["output_tokens"] = meta["output_tokens"]
        elif meta.get("completion_tokens") is not None:
            usage["output_tokens"] = meta["completion_tokens"]
        details = meta.get("input_token_details") or {}
        usage["cache_read"] = details.get("cache_read") or 0
        usage["cache_write"] = details.get("cache_creation") or 0
    response = getattr(message, "response_metadata", None) or {}
    billed = response.get("billed_usd") or []
    if billed and all(isinstance(cost, (int, float)) for cost in billed):
        usage["cost_usd"] = sum(billed)
    finish = response.get("finish_reason")
    if finish:
        usage["finish"] = finish


def _attach(model: BaseChatModel, callback: BaseCallbackHandler | None) -> BaseChatModel:
    if callback is None:
        return model
    model.callbacks = [*(getattr(model, "callbacks", None) or []), callback]
    return model


def _built_model(chat: OpenAIClient | None, key: str, model: str, reasoning: str,
                 headers: dict[str, str] | None, *, permit: AiPermit, levers: PlanLevers | None = None, web_search: bool = False,
                 app_config: Config | None = None, callback: BaseCallbackHandler | None = None) -> BaseChatModel:
    if levers is None:
        lc = chat_model(
            permit=permit, api_key=key, model=model, base_url=getattr(chat, "base_url", ""),
            reasoning=reasoning, headers=headers)
    else:
        from app.framework.llm import chat_model_for
        lc = chat_model_for(
            levers, permit=permit, web_search=web_search, streaming=True, config=cast("Config", app_config))
    return _attach(lc, callback)


async def complete_langchain(chat: OpenAIClient | None, key: str, model: str, system: str,
                             user: str, reasoning: str = "",
                             headers: dict[str, str] | None = None, *, permit: AiPermit, levers: PlanLevers | None = None,
                             web_search: bool = False,
                             app_config: Config | None = None, callback: BaseCallbackHandler | None = None) -> ent.AICompletion:
    lc = _built_model(
        chat, key, model, reasoning, headers, permit=permit, levers=levers, web_search=web_search,
        app_config=app_config, callback=callback)
    messages = render_messages(system, user)
    result = await lc.ainvoke(messages)
    usage: dict[str, Any] = {}
    _apply_usage(result, usage)
    return ent.AICompletion(
        text=_content(result),
        input_tokens=usage.get("input_tokens", 0),
        output_tokens=usage.get("output_tokens", 0), usage=usage)


async def stream_langchain(chat: OpenAIClient | None, key: str, model: str, system: str, user: str,
                           usage: dict[str, Any], reasoning: str = "",
                           headers: dict[str, str] | None = None,
                           assistant_prefix: str = "", *, permit: AiPermit, levers: PlanLevers | None = None,
                           web_search: bool = False,
                           app_config: Config | None = None, callback: BaseCallbackHandler | None = None) -> AsyncIterator[str]:
    lc = _built_model(
        chat, key, model, reasoning, headers, permit=permit, levers=levers, web_search=web_search,
        app_config=app_config, callback=callback)
    messages = render_messages(system, user, assistant_prefix)
    async for chunk in lc.astream(messages):
        _apply_usage(chunk, usage)
        text = _content(chunk)
        if text:
            yield text


async def complete_or_none(chat: OpenAIClient | None, key: str, model: str, system: str, user: str,
                           reasoning: str = "", headers: dict[str, str] | None = None,
                           **factory: Any) -> ent.AICompletion | None:
    if not use_langchain() or not openai_compatible(chat):
        return None
    try:
        return await complete_langchain(
            chat, key, model, system, user, reasoning, headers, **factory)
    except ImportError:
        return None


def stream_or_none(chat: OpenAIClient | None, key: str, model: str, system: str, user: str,
                   usage: dict[str, Any], reasoning: str = "",
                   headers: dict[str, str] | None = None, assistant_prefix: str = "",
                   **factory: Any) -> AsyncIterator[str] | None:
    if not use_langchain() or not openai_compatible(chat):
        return None
    return stream_langchain(
        chat, key, model, system, user, usage, reasoning, headers,
        assistant_prefix, **factory)
