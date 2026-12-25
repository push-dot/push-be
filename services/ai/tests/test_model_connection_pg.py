"""A queued turn and the connection to the provider, over the whole path, real Postgres."""

from __future__ import annotations

import os

import pytest

asyncpg = pytest.importorskip("asyncpg")

from app.config import Config  # noqa: E402
from app.framework import model_http  # noqa: E402
from tests.keepalive_provider import DROP, KeepAlive  # noqa: E402
from tests.provider_turn import ANSWER, COST, answer, chat  # noqa: E402
from tests.test_turn_first_word_pg import _short_waits, _turn, pool  # noqa: E402,F401

pytestmark = pytest.mark.skipif(
    not os.environ.get("BILLING_PG_URL"), reason="BILLING_PG_URL not set"
)


@pytest.fixture(autouse=True)
async def _closed_after():
    yield
    await model_http.aclose()


async def test_the_next_turn_finds_the_connection_of_the_one_before(pool, caplog):  # noqa: F811
    async with KeepAlive(answer()) as provider:
        person = await chat(pool, provider.url)
        first = await _turn(person, caplog)
        second = await _turn(person, caplog)
    assert (first["modelConnection"], second["modelConnection"]) == ("new", "open")
    assert provider.connections == 1


async def test_a_claimed_turn_opens_the_connection_beside_its_reads(pool, caplog):  # noqa: F811
    async with KeepAlive(answer()) as provider:
        person = await chat(pool, provider.url)
        person.svc.ai.config = Config(managed_ai_key="k", ai_base_url=provider.url)
        line = await _turn(person, caplog)
    assert [what for _, what, _ in provider.requests] == [
        "GET /v1/key", "POST /v1/chat/completions"]
    assert line["modelConnection"] == "open"


async def test_a_turn_on_a_connection_the_provider_closed_is_answered_and_booked_once(
        pool, caplog):  # noqa: F811
    async with KeepAlive(answer(), DROP, answer()) as provider:
        person = await chat(pool, provider.url)
        await _turn(person, caplog)
        job = await person.send("다시")
        assert await person.work() == "done"
        seen = await person.seen(job)
    assert [n for n, what, _ in provider.requests] == [1, 1, 2]
    assert seen.said == ANSWER and seen.errors == []
    assert seen.hold == ("SETTLED", COST) and len(seen.usage) == 1
