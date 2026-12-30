"""A busy provider (429, or 402 from the in-flight budget) waits and tries the same model again."""

from __future__ import annotations

from dataclasses import dataclass
from types import SimpleNamespace
from typing import ClassVar
from uuid import uuid4

import httpx
import pytest
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage
from pydantic import BaseModel

from app.domain import entities as ent
from app.domain.errors import DomainError
from app.domain.ui_text import english_text
from app.framework.provider_failure import (
    AUTH,
    CREDIT,
    RATE_LIMIT,
    category_of,
    is_busy,
    provider_error_should_not_retry,
)
from app.harness.model import BUSY_WAIT_S, GateModel, _wait_busy
from app.harness.status import BUSY, THINKING, Run, current_run, thinking
from tests.harness_fakes import USER, Gate, managed_ai

IN_FLIGHT = "openrouter_in_flight_budget"
_USAGE = {"input_tokens": 4, "output_tokens": 2, "total_tokens": 6}
_SONNET = "anthropic/claude-sonnet-5-5"


@dataclass
class _Step:
    status: int = 200
    limit: str | None = None
    retry_after: str | None = None
    message: str = "busy"
    cut: bool = False


class _Script:
    """One HTTP round per attempt, through a fake transport. Errors are the SDK's own."""

    steps: ClassVar[list[_Step]] = []
    models: ClassVar[list[str]] = []
    errors: ClassVar[list[BaseException]] = []
    answer: ClassVar[str] = "답"

    def __init__(self, **kwargs):
        type(self).models.append(kwargs["model"])

    def bind_tools(self, tools, **kwargs):
        return self

    async def _round(self, kwargs):
        def handler(request: httpx.Request) -> httpx.Response:
            step = type(self).steps.pop(0)
            return _response(step, request)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler), timeout=1) as client:
            response = await client.post("https://openrouter.ai/api/v1/chat/completions")
        if response.status_code >= 400:
            err = _sdk(response)
            type(self).errors.append(err)
            await _tell(kwargs, "on_llm_error", err)
            raise err
        return response

    async def ainvoke(self, messages, **kwargs):
        await self._round(kwargs)
        message = AIMessage(content=type(self).answer, usage_metadata=_USAGE)
        await _tell(kwargs, "on_llm_end", message)
        return message

    async def astream(self, messages, **kwargs):
        response = await self._round(kwargs)
        if response.headers.get("x-cut") == "1":
            yield AIMessageChunk(content="안")
            failed = httpx.Response(
                429, json={"error": {"message": "slow down"}},
                headers={"retry-after": "2"}, request=response.request)
            raise _sdk(failed)
        message = AIMessage(content=type(self).answer, usage_metadata=_USAGE)
        yield AIMessageChunk(content=type(self).answer, usage_metadata=_USAGE)
        await _tell(kwargs, "on_llm_end", message)


class _Found(BaseModel):
    ok: bool


class _Store:
    def __init__(self):
        self.settled: list = []

    async def settle(self, reservation_id, incoming, outgoing, cost, generation=None):
        self.settled.append((incoming, outgoing))

    async def release(self, reservation_id, generation=None):
        self.settled.append(("release",))

    async def fail(self, *args, **kwargs):
        self.settled.append(("fail",))


class _Gate(Gate):
    def __init__(self, turn):
        super().__init__()
        self.turn = turn
        self.holds: list[dict] = []
        self.usage = _Store()

    def _levers_config(self):
        from app.config import Config
        return Config(model_fallback="anthropic/claude-haiku-5-5")

    async def raise_hold(self, job_id, usage_id, total, least):
        self.holds.append(dict(self.turn.get("open_calls") or {}))
        return None


def _response(step: _Step, request: httpx.Request) -> httpx.Response:
    if step.status < 400:
        headers = {"x-cut": "1"} if step.cut else {}
        return httpx.Response(step.status, headers=headers, json={"ok": True}, request=request)
    error: dict = {"message": step.message}
    if step.limit is not None:
        error["metadata"] = {"limit_source": step.limit}
    headers = {}
    if step.retry_after is not None:
        headers["retry-after"] = step.retry_after
    return httpx.Response(step.status, headers=headers, json={"error": error}, request=request)


def _sdk(response: httpx.Response):
    from openai import OpenAI

    try:
        body = response.json()
    except ValueError:
        body = {}
    return OpenAI(api_key="test", base_url="https://openrouter.ai/api/v1")._make_status_error(
        str(body.get("error", {}).get("message") or f"Error code: {response.status_code}"),
        body=body, response=response)


def _status_error(status: int, body: dict, retry_after: str | None = None):
    from openai import APIStatusError, RateLimitError

    headers = {"retry-after": retry_after} if retry_after else {}
    request = httpx.Request("POST", "https://openrouter.ai/api/v1/chat/completions")
    response = httpx.Response(status, headers=headers, request=request)
    message = str(body.get("message") or body.get("error", {}).get("message") or status)
    if status == 429:
        return RateLimitError(message, response=response, body=body)
    return APIStatusError(message, response=response, body=body)


async def _tell(kwargs, name, payload):
    callbacks = ((kwargs.get("config") or {}).get("callbacks") or [])
    if name == "on_llm_end":
        response = SimpleNamespace(
            generations=[[SimpleNamespace(message=payload)]], llm_output=None)
        for callback in callbacks:
            await callback.on_llm_end(response, run_id=uuid4())
        return
    for callback in callbacks:
        await callback.on_llm_error(payload, run_id=uuid4())


def _patch(monkeypatch) -> list[float]:
    slept: list[float] = []

    async def sleep(seconds):
        slept.append(seconds)

    monkeypatch.setattr("app.harness.model._sleep", sleep)
    monkeypatch.setattr("app.harness.model._uniform", lambda low, high: low)
    return slept


def _prepare(steps: list[_Step], answer: str = "답") -> tuple[_Gate, dict, GateModel]:
    turn: dict = {}
    gate = _Gate(turn)
    _Script.steps = list(steps)
    _Script.models = []
    _Script.errors = []
    _Script.answer = answer
    model = GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", turn, cls=_Script)
    return gate, turn, model


def _counts_as_circuit(err: BaseException) -> bool:
    """The provider hold records only these. A busy error must not be one of them."""
    return category_of(err) in {AUTH, CREDIT}


def test_the_status_line_has_its_english():
    assert english_text(BUSY) == "Busy right now, waiting a moment"
    assert BUSY_WAIT_S == 30


def test_both_body_shapes_of_an_in_flight_402_are_a_rate_limit():
    outer = {"error": {
        "message": "insufficient credits",
        "metadata": {"limit_source": IN_FLIGHT},
    }}
    for body in (outer, outer["error"]):
        err = _status_error(402, body)
        assert is_busy(err)
        assert category_of(err) == RATE_LIMIT
        assert provider_error_should_not_retry(err) is False
        assert not _counts_as_circuit(err)


def test_the_sdk_stores_the_inner_error_and_it_stays_busy():
    from openai import OpenAI

    outer = {"error": {
        "message": "You have limited available credits",
        "metadata": {"limit_source": IN_FLIGHT},
    }}
    request = httpx.Request("POST", "https://openrouter.ai/api/v1/chat/completions")
    response = httpx.Response(402, request=request)
    err = OpenAI(api_key="test", base_url="https://openrouter.ai/api/v1")._make_status_error(
        "You have limited available credits", body=outer, response=response)
    assert err.body == outer["error"]
    assert is_busy(err) and category_of(err) == RATE_LIMIT
    assert provider_error_should_not_retry(err) is False


@pytest.mark.parametrize("limit", ["openrouter_credits", "openrouter_key_limit", None])
def test_a_real_credit_402_stays_credit(limit):
    error: dict = {"message": "insufficient credits"}
    if limit is not None:
        error["metadata"] = {"limit_source": limit}
    err = _status_error(402, error)
    assert not is_busy(err)
    assert category_of(err) == CREDIT
    assert provider_error_should_not_retry(err) is True
    assert _counts_as_circuit(err)


def test_a_429_is_busy_even_when_its_text_mentions_credits():
    err = _status_error(429, {"message": "insufficient credits"})
    assert is_busy(err) and category_of(err) == RATE_LIMIT
    assert provider_error_should_not_retry(err) is False


def test_wait_busy_follows_retry_after_and_then_wider_bands(monkeypatch):
    monkeypatch.setattr("app.harness.model._uniform", lambda low, high: low)
    plain = _status_error(429, {"message": "slow"})
    assert (_wait_busy(plain, 0), _wait_busy(plain, 3), _wait_busy(plain, 9)) == (1, 2, 4)
    assert _wait_busy(plain, 29) is None
    assert _wait_busy(_status_error(429, {"message": "slow"}, "0.1"), 0) == 0.5
    assert _wait_busy(_status_error(429, {"message": "slow"}, "120"), 0) is None
    assert _wait_busy(_status_error(429, {"message": "slow"}, "15"), 20) is None
    assert _wait_busy(_status_error(429, {"message": "slow"}, "5"), 20) == 5


def _in_flight(retry_after: str | None = None) -> _Step:
    return _Step(402, IN_FLIGHT, retry_after, "insufficient credits, too many requests are in flight")


async def _listen(model, call, *, then_think=True):
    run = Run("job", "2026-01-01T00:00:00.000000Z", True)
    token = current_run.set(run)
    try:
        if call == "stream":
            parts = [chunk.content async for chunk in model.astream([HumanMessage(content="안녕")])]
            result = "".join(parts)
        elif call == "invoke":
            result = (await model.ainvoke([HumanMessage(content="안녕")])).content
        else:
            result = await model.astructured(_Found, [HumanMessage(content="안녕")])
        if then_think:
            thinking()
    finally:
        current_run.reset(token)
    return result


@pytest.mark.parametrize("call", ["stream", "invoke", "structured"])
async def test_an_in_flight_402_twice_then_answers(monkeypatch, call):
    slept = _patch(monkeypatch)
    events: list = []
    monkeypatch.setattr("app.harness.tools.get_stream_writer", lambda: events.append)
    answer = '{"ok": true}' if call == "structured" else "답"
    gate, _turn, model = _prepare([_in_flight(), _in_flight(), _Step()], answer)
    result = await _listen(model, call)

    assert result == (_Found(ok=True) if call == "structured" else answer)
    assert BUSY not in str(result)
    assert slept == [1.0, 2.0]
    assert [event["text"] for event in events] == [BUSY, THINKING]
    assert gate.usage.settled == [(4, 2)]
    assert gate.reserved == ["job"]
    assert [len(held) for held in gate.holds] == [1, 1, 1]
    assert len({next(iter(held)) for held in gate.holds}) == 1
    assert _Script.steps == []
    assert _Script.models == [_SONNET, _SONNET, _SONNET]
    assert _Script.errors and all(not _counts_as_circuit(err) for err in _Script.errors)
    assert all(provider_error_should_not_retry(err) is False for err in _Script.errors)


async def test_a_credit_402_is_credit_and_the_circuit_counts_it(monkeypatch):
    slept = _patch(monkeypatch)
    gate, _turn, model = _prepare([_Step(402, "openrouter_credits", message="insufficient credits")])
    with pytest.raises(DomainError) as err:
        await _listen(model, "stream")
    assert err.value.details["cause"] == CREDIT
    assert err.value.message == "AI provider credits are insufficient for this request"
    assert slept == []
    assert _Script.models == [_SONNET]
    assert len(_Script.errors) == 1 and _counts_as_circuit(_Script.errors[0])
    assert provider_error_should_not_retry(err.value) is True
    assert gate.usage.settled == []


async def test_retry_after_two_seconds_waits_that_long(monkeypatch):
    slept = _patch(monkeypatch)
    events: list = []
    monkeypatch.setattr("app.harness.tools.get_stream_writer", lambda: events.append)
    _gate, _turn, model = _prepare([_Step(429, retry_after="2", message="slow down"), _Step()])
    assert await _listen(model, "stream") == "답"
    assert slept == [2.0]
    assert [event["text"] for event in events] == [BUSY, THINKING]


async def test_retry_after_longer_than_the_budget_fails_at_once(monkeypatch):
    slept = _patch(monkeypatch)
    _gate, _turn, model = _prepare([_Step(429, retry_after="120", message="slow down")])
    with pytest.raises(DomainError) as err:
        await _listen(model, "stream")
    assert err.value.details["cause"] == RATE_LIMIT
    assert err.value.message == "AI provider request failed"
    assert slept == []
    assert _Script.models == [_SONNET]


async def test_a_429_after_the_first_token_is_not_retried(monkeypatch):
    slept = _patch(monkeypatch)
    _gate, _turn, model = _prepare([_Step(cut=True)])
    parts: list[str] = []
    with pytest.raises(DomainError) as err:
        async for chunk in model.astream([HumanMessage(content="안녕")]):
            parts.append(chunk.content)
    assert parts == ["안"]
    assert err.value.details["cause"] == RATE_LIMIT
    assert slept == []
    assert _Script.models == [_SONNET]
    assert _Script.steps == []


async def test_a_helper_model_waits_without_a_status_line(monkeypatch):
    slept = _patch(monkeypatch)
    events: list = []
    monkeypatch.setattr("app.harness.tools.get_stream_writer", lambda: events.append)
    _gate, _turn, model = _prepare([_Step(429, retry_after="2", message="slow down"), _Step()])
    model.tier = "summary"
    assert await _listen(model, "stream", then_think=False) == "답"
    assert slept == [2.0]
    assert events == []


async def test_a_server_error_after_a_busy_wait_does_not_fall_back(monkeypatch):
    slept = _patch(monkeypatch)
    _gate, _turn, model = _prepare([_in_flight(), _Step(502, message="down")])
    with pytest.raises(DomainError) as err:
        await _listen(model, "stream")
    assert err.value.details["cause"] == "upstream"
    assert slept == [1.0]
    assert _Script.models == [_SONNET, _SONNET]
