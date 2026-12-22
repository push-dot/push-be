from __future__ import annotations

from functools import lru_cache
from typing import Final

from app.domain import entities as ent
from app.domain.plan_levers import openrouter_route
from app.framework.flag import use_langchain
from app.framework.permit import AiPermit
from app.framework.prompts import render_messages


def openai_compatible(chat) -> bool:
    from app.infrastructure.openai_client import OpenAIClient
    return isinstance(chat, OpenAIClient)


# SDK defaults are a 600s timeout and 2 retries; provider errors fail the job without a queue retry.
_TIMEOUT_SECONDS: Final = 60
_MAX_RETRIES: Final = 1


@lru_cache(maxsize=1)
def _asking_model():
    """ChatOpenAI that asks its permit before each request leaves. The service only calls models from async code."""
    from langchain_openai import ChatOpenAI
    from pydantic import PrivateAttr

    class ChatOpenAIWithPermit(ChatOpenAI):
        _permit: AiPermit = PrivateAttr()

        async def _agenerate(self, *args, **kwargs):
            await self._permit.check()
            return await super()._agenerate(*args, **kwargs)

        async def _astream(self, *args, **kwargs):
            await self._permit.check()
            async for chunk in super()._astream(*args, **kwargs):
                yield chunk

        def _generate(self, *args, **kwargs):
            raise RuntimeError("call the model from async code: the permit is asked there")

        def _stream(self, *args, **kwargs):
            raise RuntimeError("call the model from async code: the permit is asked there")

    return ChatOpenAIWithPermit


def chat_model(*, permit: AiPermit, api_key: str, model: str, base_url: str,
               reasoning: str = "", headers: dict | None = None,
               cls=None, streaming: bool = True, temperature: float | None = None,
               max_tokens: int = 8192, vision: bool = False,
               http_async_client=None):
    """OpenAI-compatible chat model. Tools are not bound to this call."""
    if cls is None and not (api_key or "").strip():
        from app.domain.errors import not_configured
        raise not_configured("managed AI is not configured")
    if not isinstance(permit, AiPermit):
        raise TypeError("name the user this request is made for: permit=AiPermit(db.q, user_id)")
    asking = cls is None
    if asking:
        cls = _asking_model()
    kwargs = {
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
    extra_body: dict = (
        openrouter_route(model, vision=True) if vision else openrouter_route(model))
    if reasoning:
        extra_body["reasoning"] = {"effort": reasoning}
    kwargs["extra_body"] = extra_body
    if headers:
        kwargs["default_headers"] = headers
    if http_async_client is not None:
        kwargs["http_async_client"] = http_async_client
    chat = cls(**kwargs)
    if asking:
        chat._permit = permit
    return chat


def _content(message) -> str:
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


def _apply_usage(message, usage: dict) -> None:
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
    finish = (getattr(message, "response_metadata", None) or {}).get(
        "finish_reason")
    if finish:
        usage["finish"] = finish


def _attach(model, callback):
    if callback is None:
        return model
    model.callbacks = [*(getattr(model, "callbacks", None) or []), callback]
    return model


def _built_model(chat, key: str, model: str, reasoning: str,
                 headers: dict | None, *, permit: AiPermit, levers=None, web_search: bool = False,
                 app_config=None, callback=None):
    if levers is None:
        lc = chat_model(
            permit=permit, api_key=key, model=model, base_url=getattr(chat, "base_url", ""),
            reasoning=reasoning, headers=headers)
    else:
        from app.framework.llm import chat_model_for
        lc = chat_model_for(
            levers, permit=permit, web_search=web_search, streaming=True, config=app_config)
    return _attach(lc, callback)


async def complete_langchain(chat, key: str, model: str, system: str,
                             user: str, reasoning: str = "",
                             headers: dict | None = None, *, permit: AiPermit, levers=None,
                             web_search: bool = False,
                             app_config=None, callback=None) -> ent.AICompletion:
    lc = _built_model(
        chat, key, model, reasoning, headers, permit=permit, levers=levers, web_search=web_search,
        app_config=app_config, callback=callback)
    messages = render_messages(system, user)
    result = await lc.ainvoke(messages)
    usage: dict = {}
    _apply_usage(result, usage)
    return ent.AICompletion(
        text=_content(result),
        input_tokens=usage.get("input_tokens", 0),
        output_tokens=usage.get("output_tokens", 0))


async def stream_langchain(chat, key: str, model: str, system: str, user: str,
                           usage: dict, reasoning: str = "",
                           headers: dict | None = None,
                           assistant_prefix: str = "", *, permit: AiPermit, levers=None,
                           web_search: bool = False,
                           app_config=None, callback=None):
    lc = _built_model(
        chat, key, model, reasoning, headers, permit=permit, levers=levers, web_search=web_search,
        app_config=app_config, callback=callback)
    messages = render_messages(system, user, assistant_prefix)
    async for chunk in lc.astream(messages):
        _apply_usage(chunk, usage)
        text = _content(chunk)
        if text:
            yield text


async def complete_or_none(chat, key: str, model: str, system: str, user: str,
                           reasoning: str = "", headers: dict | None = None,
                           **factory):
    if not use_langchain() or not openai_compatible(chat):
        return None
    try:
        return await complete_langchain(
            chat, key, model, system, user, reasoning, headers, **factory)
    except ImportError:
        return None


def stream_or_none(chat, key: str, model: str, system: str, user: str,
                   usage: dict, reasoning: str = "",
                   headers: dict | None = None, assistant_prefix: str = "",
                   **factory):
    if not use_langchain() or not openai_compatible(chat):
        return None
    return stream_langchain(
        chat, key, model, system, user, usage, reasoning, headers,
        assistant_prefix, **factory)
