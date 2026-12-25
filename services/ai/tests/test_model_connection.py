"""The connection to the model provider stays open and is opened early, over a loopback server."""

from __future__ import annotations

import asyncio
import math

import pytest

from app.domain.errors import DomainError
from app.framework import model_http
from app.framework.models import chat_model
from tests.keepalive_provider import DROP, KeepAlive
from tests.permits import PERMIT
from tests.provider_turn import ANSWER, answer

MODEL = "deepseek/deepseek-v4.1-flash-1017"


@pytest.fixture(autouse=True)
async def _closed_after():
    yield
    await model_http.aclose()


async def _ask(url: str, key: str = "k", **kwargs) -> str:
    model = chat_model(permit=PERMIT, api_key=key, model=MODEL, base_url=url, **kwargs)
    return (await model.ainvoke("안녕")).content


async def _warm(url: str, permit=PERMIT, key: str = "k") -> None:
    model_http.warm_soon(permit, key, url)
    if task := model_http._state().warming:
        await task


def _posts(provider) -> list:
    return [r for r in provider.requests if r[1].startswith("POST")]


async def test_every_model_shares_one_client_with_the_limits_of_before_and_a_long_keepalive():
    async with KeepAlive(answer()) as provider:
        first = chat_model(permit=PERMIT, api_key="a", model=MODEL, base_url=provider.url)
        second = chat_model(permit=PERMIT, api_key="b", model=MODEL, base_url=provider.url)
    client = model_http.shared_client(60)
    assert first.http_async_client is client and second.http_async_client is client
    pool = client._transport._pool
    assert (pool._max_connections, pool._max_keepalive_connections) == (1000, 100)
    assert pool._keepalive_expiry == 240
    assert (client.timeout.read, client.timeout.connect) == (60, 60)
    await model_http.aclose()
    assert client.is_closed
    assert model_http.shared_client(60) is not client


async def test_two_keys_on_one_connection_each_send_their_own():
    async with KeepAlive(answer()) as provider:
        assert await _ask(provider.url, "first") == ANSWER
        assert await _ask(provider.url, "second", headers={"x-mine": "1"}) == ANSWER
        kept = model_http.shared_client(60).headers
    assert [(n, auth) for n, _, auth in provider.requests] == [
        (1, "Bearer first"), (1, "Bearer second")]
    assert "authorization" not in kept and "x-mine" not in kept


async def test_the_early_request_opens_the_connection_the_model_request_uses():
    async with KeepAlive(answer()) as provider:
        assert not model_http.connection_open()
        await _warm(provider.url)
        assert model_http.connection_open()
        await _ask(provider.url)
    assert [(n, what) for n, what, _ in provider.requests] == [
        (1, "GET /v1/key"), (1, "POST /v1/chat/completions")]
    assert provider.requests[0][2] == "Bearer k"


async def test_the_early_request_is_not_sent_twice_within_its_time_or_beside_an_open_connection():
    async with KeepAlive(answer()) as provider:
        await _warm(provider.url)
        await provider.hang_up()
        assert not model_http.connection_open()
        await _warm(provider.url)  # closed by the other side, but one ran a moment ago
        assert len(provider.requests) == 1
        model_http._state().warmed_at -= model_http.WARM_EVERY_S
        await _warm(provider.url)
        assert len(provider.requests) == 2
        model_http._state().warmed_at = -math.inf
        await _warm(provider.url)  # a connection is open
        assert len(provider.requests) == 2


async def test_two_claims_at_once_send_one_early_request():
    async with KeepAlive(answer()) as provider:
        model_http.warm_soon(PERMIT, "k", provider.url)
        model_http.warm_soon(PERMIT, "k", provider.url)
        await model_http._state().warming
    assert len(provider.requests) == 1


async def test_a_person_who_said_no_ai_sends_nothing():
    class No:
        async def check(self):
            raise DomainError(403, "consent_required", "no")

    async with KeepAlive(answer()) as provider:
        await _warm(provider.url, No())
        await asyncio.sleep(0.05)
    assert provider.requests == [] and provider.connections == 0
    assert model_http._state().warmed_at == -math.inf


async def test_a_failed_early_request_says_nothing(caplog):
    await _warm("http://127.0.0.1:1/v1")
    assert not [r for r in caplog.records if r.levelname in ("WARNING", "ERROR")]


async def test_a_connection_closed_while_idle_is_not_used_again():
    async with KeepAlive(answer()) as provider:
        await _ask(provider.url)
        await provider.hang_up()
        assert await _ask(provider.url) == ANSWER
    assert [n for n, _, _ in _posts(provider)] == [1, 2]


async def test_a_request_that_got_no_byte_on_an_old_connection_is_repeated_once():
    async with KeepAlive(answer(), DROP, answer()) as provider:
        await _ask(provider.url)
        assert await _ask(provider.url) == ANSWER
    assert [n for n, _, _ in _posts(provider)] == [1, 1, 2]


async def test_a_stream_cut_in_the_middle_closes_without_waiting_for_its_end():
    async with KeepAlive(("partial", "하나 둘", "stall")) as provider:
        client = model_http.shared_client(60)
        async with asyncio.timeout(2):
            async with client.stream("POST", provider.url + "/chat/completions", json={}) as reply:
                async for _ in reply.aiter_bytes():
                    break
        assert not model_http.connection_open()


async def test_the_stopping_worker_closes_the_client():
    from types import SimpleNamespace

    from app.main import _shutdown

    client = model_http.shared_client(60)
    await _shutdown(SimpleNamespace(state=SimpleNamespace(exit_stack=None)))
    assert client.is_closed
