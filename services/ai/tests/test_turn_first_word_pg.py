"""The one `turn.first_word` line of a turn, over the whole path, real Postgres."""

from __future__ import annotations

import asyncio
import json
import logging
import os
from uuid import UUID

import pytest

asyncpg = pytest.importorskip("asyncpg")

from app.framework import models, turn_times  # noqa: E402
from app.harness import graph, jobs, model  # noqa: E402
from app.harness.personal import conversation_memory  # noqa: E402
from tests.provider_turn import ANSWER, USAGE, Provider, answer, chat, shorten, tool_call  # noqa: E402

pytestmark = pytest.mark.skipif(
    not os.environ.get("BILLING_PG_URL"), reason="BILLING_PG_URL not set"
)

SENT = "저는 부산에 살아요. 기억해 줘"
PLAIN = [
    "claimed",
    "locked",
    "opened",
    "consent_lang",
    "state_read",
    "account_reads",
    "turn_ready",
    "graph_started",
    "prompt_reads",
    "context_ready",
    "credits_booked",
    "model_request",
    "first_piece",
    "first_word",
]
ONE_TOOL = [
    *PLAIN[:-1],
    "tool_call_known",
    "tool_done",
    "prompt_reads_2",
    "context_ready_2",
    "credits_booked_2",
    "model_request_2",
    "first_piece_2",
    "first_word",
]


@pytest.fixture(autouse=True)
def _short_waits(monkeypatch, caplog):
    shorten(monkeypatch)
    # No test here is about a provider that is late: the first call of a process imports for longer than 1 s.
    for owner, name in ((models, "_TIMEOUT_SECONDS"), (graph, "FIRST_CHUNK_TIMEOUT_S"), (graph, "CHUNK_IDLE_TIMEOUT_S")):
        monkeypatch.setattr(owner, name, 30.0)
    monkeypatch.setattr(model, "_CALL_TIMEOUT_SECONDS", 60)
    caplog.set_level(logging.INFO, logger="app.framework.turn_times")


@pytest.fixture
async def pool():
    made = await asyncpg.create_pool(os.environ["BILLING_PG_URL"], min_size=1, max_size=4)
    yield made
    await made.close()


def _lines(caplog) -> list[dict]:
    return [
        json.loads(r.message)
        for r in caplog.records
        if r.name == "app.framework.turn_times" and r.levelno == logging.INFO
    ]


async def _turn(person, caplog):
    job = await person.send(SENT)
    assert await asyncio.wait_for(person.work(), 40) == "done"
    [line] = [line for line in _lines(caplog) if line["jobId"] == str(job)]
    return line


@pytest.mark.parametrize("kind", ["chat", "employer_ai"])
async def test_a_plain_turn_logs_its_steps_once(pool, caplog, kind):
    async with Provider(answer()) as provider:
        person = await chat(pool, provider.url, kind=kind)
        line = await _turn(person, caplog)
    assert line["event"] == "turn.first_word"
    assert line["botKind"] == ("push" if kind == "chat" else "employer")
    steps = list(line["stepsMs"])
    if kind == "chat":
        assert steps == PLAIN
    assert steps[:4] == PLAIN[:4] and steps[-4:] == PLAIN[-4:]
    assert abs(sum(line["stepsMs"].values()) - line["totalMs"]) <= len(steps)
    assert line["queuedMs"] >= 0 and line["toolCalls"] == 0 and line["dbQueriesBeforeModel"] > 0
    assert set(line) == {
        "event",
        "jobId",
        "botKind",
        "queuedMs",
        "stepsMs",
        "totalMs",
        "dbQueriesBeforeModel",
        "toolCalls",
        "modelConnection",
    }
    written = json.dumps(line, ensure_ascii=False)
    assert "부산" not in written and ANSWER not in written and str(person.user) not in written


async def test_a_turn_with_a_tool_marks_the_tool_and_the_second_request(pool, caplog):
    async with Provider(
        tool_call("remember", '{"text":"저는 부산에 살아요"}'), answer()
    ) as provider:
        person = await chat(pool, provider.url)
        line = await _turn(person, caplog)
    assert list(line["stepsMs"]) == ONE_TOOL
    assert line["toolCalls"] == 1


async def test_two_turns_at_once_do_not_mix_their_marks(pool, caplog):
    async with Provider(answer()) as provider:
        people = [await chat(pool, provider.url) for _ in range(2)]
        lines = await asyncio.gather(*(_turn(person, caplog) for person in people))
    assert [list(line["stepsMs"]) for line in lines] == [PLAIN, PLAIN]


async def test_a_broken_mark_does_not_break_a_turn(pool, caplog, monkeypatch):
    ticks = iter([0.0])
    monkeypatch.setattr(
        turn_times, "_now", lambda: next(ticks)
    )  # every mark after the first raises
    async with Provider(answer()) as provider:
        person = await chat(pool, provider.url)
        job = await person.send(SENT)
        assert await asyncio.wait_for(person.work(), 40) == "done"
        assert (await person.seen(job)).said == ANSWER


class _Embedder:
    model = "fake"

    async def embed(self, texts):
        return [[0.1] * 1024 for _ in texts]


async def test_the_search_for_past_talk_marks_the_embedding_on_its_own(pool, caplog, monkeypatch):
    monkeypatch.setattr(conversation_memory, "shared_embedder", _Embedder)
    async with Provider(answer()) as provider:
        person = await chat(pool, provider.url)
        await pool.execute(
            "UPDATE user_consents SET conversation_memory = true, "
            "conversation_memory_version = '2.0' WHERE user_id = $1",
            person.user,
        )
        line = await _turn(person, caplog)
    steps = list(line["stepsMs"])
    assert steps[steps.index("graph_started") + 1 :][:2] == ["embedded", "prompt_reads"]


async def test_the_first_piece_is_written_at_once_and_the_rest_together(pool, caplog, monkeypatch):
    # No batch closes on time, so only the rule for the first piece writes while the model is quiet.
    monkeypatch.setattr(jobs, "_TOKEN_FLUSH_SECONDS", 60)
    written_before_the_rest = []

    async def first_is_written():
        for _ in range(500):
            if await pool.fetchval(
                "SELECT 1 FROM chat_events e JOIN ai_jobs j ON j.id = e.job_id WHERE j.user_id = $1 AND e.type = 'token'",
                person.user,
            ):
                break
            await asyncio.sleep(0.02)
        written_before_the_rest.append(bool(await pool.fetchval(
            "SELECT 1 FROM chat_events e JOIN ai_jobs j ON j.id = e.job_id WHERE j.user_id = $1 AND e.type = 'token'",
            person.user)))

    pieces = [{"content": "하나 "}, {"until": first_is_written}, {"content": "둘 "}, {"content": "셋"}]
    async with Provider(("stream", pieces, "stop", USAGE)) as provider:
        person = await chat(pool, provider.url)
        line = await _turn(person, caplog)
    written = await pool.fetch(
        "SELECT payload->>'text' AS text FROM chat_events "
        "WHERE job_id = $1 AND type = 'token' ORDER BY id",
        UUID(line["jobId"]),
    )
    assert [row["text"] for row in written] == ["하나 ", "둘 셋"]
    assert written_before_the_rest == [True]
