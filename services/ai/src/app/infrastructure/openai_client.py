from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import TYPE_CHECKING, Any

import httpx

from app.domain import entities as ent
from app.domain.plan_levers import openrouter_route
from app.framework import outgoing
from app.framework.models import reported_cost
from app.framework.provider_failure import ProviderHttpError

if TYPE_CHECKING:
    from app.config import Config


def completion_body(
        model: str, messages: list[dict[str, Any]], reasoning: str = "", *, vision: bool = False) -> dict[str, Any]:
    route = openrouter_route(model, vision=True) if vision else openrouter_route(model)
    body = {"model": model, "messages": outgoing.masked_body(messages), **route}
    if reasoning:
        body["reasoning"] = {"effort": reasoning}
    return body


def stream_body(model: str, messages: list[dict[str, Any]], reasoning: str, max_tokens: int = 8192,
                *, vision: bool = False) -> dict[str, Any]:
    body = completion_body(model, messages, reasoning, vision=vision)
    body["stream"] = True
    body["stream_options"] = {"include_usage": True}
    body["max_tokens"] = max_tokens
    return body


async def probe_managed_completion(
    config: Any, transport: httpx.AsyncBaseTransport | None = None
) -> bool:
    """One-token health probe for the circuit breaker (B-28), through the same pin."""
    key = getattr(config, "managed_ai_key", "")
    if not key:
        return False
    body = completion_body(
        str(getattr(config, "model_free", "")),
        [{"role": "user", "content": "ping"}],
    )
    body["max_tokens"] = 1
    base = str(getattr(config, "ai_base_url", "")).rstrip("/")
    async with httpx.AsyncClient(transport=transport, timeout=10) as client:
        response = await client.post(
            base + "/chat/completions",
            json=body,
            headers={"Authorization": "Bearer " + key},
        )
    return response.status_code == 200


def _usage(raw: dict[str, Any], model: str) -> dict[str, Any]:
    details = raw.get("prompt_tokens_details") or {}
    return {
        "input_tokens": raw.get("prompt_tokens", 0), "output_tokens": raw.get("completion_tokens", 0),
        "cache_read": details.get("cached_tokens") or 0, "cache_write": details.get("cache_write_tokens") or 0,
        "cost_usd": reported_cost(raw, model),
    }


def _request_id(resp: httpx.Response) -> str | None:
    headers = getattr(resp, "headers", None)
    if headers is None:
        return None
    return headers.get("x-request-id") or headers.get("x-openrouter-request-id")


def _json(resp: httpx.Response) -> dict[str, Any]:
    """{} for a body that is not a JSON object, such as a proxy's error page: the status still counts."""
    try:
        body = resp.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


class OpenAIClient:
    def __init__(self, base_url: str = "https://openrouter.ai/api/v1", config: Config | None = None):
        self._client = httpx.AsyncClient(timeout=60)
        self.base_url = base_url
        self.config = config

    async def chat(self, api_key: str, model: str, system: str,
                   user: str, reasoning: str = "",
                   extra_headers: dict[str, str] | None = None,
                   vision: bool = False) -> ent.AICompletion:
        messages = ([{"role": "system", "content": system}] if system else []) + [
            {"role": "user", "content": user}]
        body = completion_body(model, messages, reasoning, vision=vision)
        headers = {"Authorization": "Bearer " + api_key}
        headers.update(extra_headers or {})
        resp = await self._client.post(
            self.base_url + "/chat/completions",
            json=body,
            headers=headers)
        body = _json(resp)
        if resp.status_code != 200:
            msg = (body.get("error") or {}).get("message") or \
                f"openai status {resp.status_code}"
            raise ProviderHttpError(resp.status_code, msg, _request_id(resp))
        if not body:
            raise ProviderHttpError(502, "openai returned an unreadable answer", _request_id(resp))
        if not body.get("choices"):
            raise ValueError("openai returned no choices")
        return ent.AICompletion(
            text=outgoing.masked_body(body["choices"][0]["message"]["content"]),
            input_tokens=(body.get("usage") or {}).get("prompt_tokens", 0),
            output_tokens=(body.get("usage") or {}).get("completion_tokens", 0),
            usage=_usage(body.get("usage") or {}, model))

    async def chat_stream(self, api_key: str, model: str, system: str,
                          user: str, usage: dict[str, Any], reasoning: str = "",
                          extra_headers: dict[str, str] | None = None,
                          assistant_prefix: str = "",
                          vision: bool = False) -> AsyncIterator[str]:
        messages = ([{"role": "system", "content": system}] if system else []) + [
            {"role": "user", "content": user}]
        if assistant_prefix:
            messages += [{"role": "assistant", "content": assistant_prefix},
                         {"role": "user", "content": "끊긴 지점부터 이어서 작성해."}]
        headers = {"Authorization": "Bearer " + api_key}
        headers.update(extra_headers or {})
        async with self._client.stream(
                "POST", self.base_url + "/chat/completions",
                json=stream_body(
                    model, messages, reasoning,
                    getattr(self.config, "chat_max_output_tokens", 8192) if self.config else 8192,
                    vision=vision),
                headers=headers) as resp:
            if resp.status_code != 200:
                await resp.aread()
                body = _json(resp)
                msg = (body.get("error") or {}).get("message") or \
                    f"openai status {resp.status_code}"
                raise ProviderHttpError(resp.status_code, msg, _request_id(resp))
            written = outgoing.StreamText()
            async for line in resp.aiter_lines():
                if not line.startswith("data:"):
                    continue
                payload = line[5:].strip()
                if payload == "[DONE]":
                    break
                chunk = json.loads(payload)
                if chunk.get("usage"):
                    usage.update(_usage(chunk["usage"], model))
                for c in chunk.get("choices") or []:
                    if c.get("finish_reason"):
                        usage["finish"] = c["finish_reason"]
                    delta = (c.get("delta") or {}).get("content")
                    if delta and (ready := written.feed(delta)):
                        yield ready
            if rest := written.end():
                yield rest

    async def aclose(self) -> None:
        await self._client.aclose()
