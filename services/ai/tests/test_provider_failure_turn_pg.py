"""The AI provider fails in the middle of a turn: what the person reads, what they pay,
how the job ends and whether the same message can be sent again. Whole path
(tests/provider_turn.py), real Postgres (BILLING_PG_URL)."""

from __future__ import annotations

import asyncio
import os
import signal
import sys
from datetime import timedelta

import pytest
from fakeredis.aioredis import FakeRedis

from app.clock import utcnow
from app.domain.errors import FAILED_REPLY
from app.harness import graph as graph_module
from app.queue import circuit
from app.queue.circuit import FAIL_THRESHOLD, ProviderCircuit
from app.queue.dispatcher import PgJobs

asyncpg = pytest.importorskip("asyncpg")

from tests.provider_turn import (  # noqa: E402
    ANSWER,
    COST,
    EMPTY,
    GRANT,
    SILENT,
    Provider,
    answer,
    chat,
    drops,
    shorten,
    stalls,
    status,
    tool_call,
)

pytestmark = pytest.mark.skipif(
    not os.environ.get("BILLING_PG_URL"), reason="BILLING_PG_URL not set"
)

SENT = {"ko": "안녕하세요", "en": "Can you help me with this?"}
FAILED = {"ko": FAILED_REPLY, "en": "I couldn't write a reply. Please send it again in a moment."}


@pytest.fixture(autouse=True)
def _short_waits(monkeypatch):
    shorten(monkeypatch)


@pytest.fixture
async def pool():
    made = await asyncpg.create_pool(os.environ["BILLING_PG_URL"], min_size=1, max_size=4)
    yield made
    await made.close()


async def _turn(person, text):
    job = await person.send(text)
    outcome = await asyncio.wait_for(person.work(), 40)
    return outcome, await person.seen(job)


async def _sends_again(person, provider, text, paid_before=0):
    """The provider is well again: the same message is answered and only that answer is charged."""
    provider.then(answer())
    outcome, got = await _turn(person, text)
    assert (outcome, got.status, got.said, got.hold) == ("done", "DONE", ANSWER, ("SETTLED", COST))
    assert got.balance == GRANT - paid_before - COST


@pytest.mark.parametrize("kind", ["chat", "employer_ai"])
@pytest.mark.parametrize(
    "script",
    [
        [status(429), answer()],
        [status(500), answer()],
        [status(502), answer()],
        [status(503), answer()],
    ],
    ids=["429", "500", "502", "503"],
)
async def test_one_refused_request_is_tried_again_and_answered(pool, kind, script):
    async with Provider(*script) as provider:
        outcome, got = await _turn(await chat(pool, provider.url, kind=kind), SENT["ko"])
        assert len(provider.asked) == 2
    assert (outcome, got.status, got.said, got.errors, got.ends) == (
        "done",
        "DONE",
        ANSWER,
        [],
        ["done"],
    )
    assert (got.hold, got.usage, got.balance) == (
        ("SETTLED", COST),
        [("SETTLED", COST)],
        GRANT - COST,
    )


@pytest.mark.parametrize("kind", ["chat", "employer_ai"])
@pytest.mark.parametrize("lang", ["ko", "en"])
@pytest.mark.parametrize(("code", "requests"), [(429, 4), (503, 4), (500, 2), (401, 1)])
async def test_a_provider_that_keeps_refusing_ends_the_turn_free(pool, kind, lang, code, requests):
    """429 and 503 also go to the fallback model once; every provider of the list refused."""
    async with Provider(status(code)) as provider:
        person = await chat(pool, provider.url, kind=kind)
        outcome, got = await _turn(person, SENT[lang])
        assert len(provider.asked) == requests
        assert (outcome, got.status, got.code, got.said) == (
            "failed",
            "FAILED",
            "PROVIDER_ERROR",
            FAILED[lang],
        )
        assert (got.ends, [error for error, _ in got.errors]) == (["error"], ["PROVIDER_ERROR"])
        assert (got.hold, got.balance) == (("RELEASED", 0), GRANT)
        await _sends_again(person, provider, SENT[lang])


@pytest.mark.parametrize("kind", ["chat", "employer_ai"])
@pytest.mark.parametrize(
    "script",
    [
        EMPTY,
        tool_call("remember", "{not json"),
    ],
    ids=["empty", "broken-tool-call"],
)
async def test_an_answer_with_nothing_in_it_is_not_charged(pool, kind, script):
    async with Provider(script) as provider:
        person = await chat(pool, provider.url, kind=kind)
        outcome, got = await _turn(person, SENT["ko"])
        assert len(provider.asked) == 2
        assert (outcome, got.status, got.said, got.ends) == (
            "failed",
            "FAILED",
            FAILED["ko"],
            ["error"],
        )
        # The two requests cost money and are written off, so the balance does not move.
        assert (got.hold, got.usage, got.balance) == (
            ("RELEASED", 2 * COST),
            [("SETTLED", 2 * COST)],
            GRANT,
        )
        await _sends_again(person, provider, SENT["ko"])


async def test_a_failure_after_a_tool_wrote_keeps_the_write_and_charges_the_call_that_asked_for_it(
    pool,
):
    memory = tool_call("remember", '{"text":"저는 부산에 살아요"}')
    async with Provider(memory, status(500)) as provider:
        person = await chat(pool, provider.url)
        await pool.execute(
            "UPDATE user_consents SET conversation_memory = true, "
            "conversation_memory_version = '2.0' "
            "WHERE user_id = $1",
            person.user,
        )
        saved = "SELECT count(*) FROM user_memories WHERE user_id = $1"
        outcome, got = await _turn(person, "저는 부산에 살아요. 기억해 줘")
        assert (outcome, got.status, got.said, got.ends) == (
            "failed",
            "FAILED",
            FAILED["ko"],
            ["error"],
        )
        assert (got.hold, got.balance) == (("RELEASED", COST), GRANT - COST)
        assert await pool.fetchval(saved, person.user) == 1
        provider.then(tool_call("remember", '{"text":"저는 부산에 살아요"}'), answer())
        outcome, again = await _turn(person, "저는 부산에 살아요. 기억해 줘")
        assert (outcome, again.status) == ("done", "DONE")
        assert await pool.fetchval(saved, person.user) == 1


@pytest.mark.parametrize("kind", ["chat", "employer_ai"])
@pytest.mark.parametrize("lang", ["ko", "en"])
async def test_a_turn_without_any_answer_fails_with_a_sentence_at_once(pool, kind, lang):
    async with Provider(SILENT) as provider:
        person = await chat(pool, provider.url, kind=kind)
        outcome, got = await _turn(person, SENT[lang])
        assert len(provider.asked) == 2
        assert (outcome, got.status, got.code, got.said) == (
            "failed",
            "FAILED",
            "PROVIDER_ERROR",
            FAILED[lang],
        )
        assert (got.ends, got.hold, got.balance) == (["error"], ("RELEASED", 0), GRANT)
        assert person.svc.messages[-1].text == FAILED[lang]
        await _sends_again(person, provider, SENT[lang])


async def test_silence_after_a_tool_ran_ends_the_same_way(pool):
    async with Provider(tool_call("remember", '{"text":"저는 부산에 살아요"}'), SILENT) as provider:
        person = await chat(pool, provider.url)
        outcome, got = await _turn(person, "저는 부산에 살아요. 기억해 줘")
        assert len(provider.asked) == 3
        assert (outcome, got.status, got.said, got.ends) == (
            "failed",
            "FAILED",
            FAILED["ko"],
            ["error"],
        )
        assert (got.hold, got.balance) == (("RELEASED", COST), GRANT - COST)


CUT = {
    "ko": "답이 중간에 끊겼어요. 한 번 더 보내 주세요.",
    "en": "The reply was cut off. Please send it again.",
}
HALF = {
    "ko": "첫 번째 문장은 여기까지예요. 두 번째 문장도 있어요. 세 번째 문장이에요. 다섯",
    "en": "Here is the first part. Here is more of it. And one more. Then",
}


@pytest.mark.parametrize("kind", ["chat", "employer_ai"])
@pytest.mark.parametrize("lang", ["ko", "en"])
@pytest.mark.parametrize("cut", [stalls, drops], ids=["silence", "connection-cut"])
async def test_a_cut_off_answer_says_so_in_the_stream_and_the_stored_reply(pool, kind, lang, cut):
    async with Provider(cut(HALF[lang])) as provider:
        person = await chat(pool, provider.url, kind=kind)
        conversation = await person.svc.conversations.get(person.user, person.conversation)
        conversation.title = ""
        await pool.execute(
            "UPDATE user_consents SET conversation_memory = true, "
            "conversation_memory_version = '2.0' WHERE user_id = $1",
            person.user,
        )
        outcome, got = await _turn(person, SENT[lang])
        assert (outcome, got.status, got.code) == ("failed", "FAILED", "TURN_INTERRUPTED")
        assert got.said.startswith(HALF[lang].split(".")[0])
        assert got.said.endswith("\n\n" + CUT[lang])
        assert got.said.count(CUT[lang]) == 1
        assert got.errors == [("TURN_INTERRUPTED", CUT[lang])]
        assert [m.text for m in person.svc.messages if m.role == "ASSISTANT"] == [got.said]
        assert (got.hold, got.balance) == (("RELEASED", 0), GRANT)
        # Half an answer names nothing and is not remembered.
        assert conversation.title == ""
        remembered = "SELECT count(*) FROM conversation_memories WHERE user_id = $1"
        assert await pool.fetchval(remembered, person.user) == 0
        conversation.title = "제목"  # the shared fake store cannot name a thread
        await _sends_again(person, provider, SENT[lang])


RESTART = {
    "ko": "답이 끊겨서 처음부터 다시 쓸게요.",
    "en": "The reply was cut off, so I'm writing it again from the start.",
}


async def _killed(pool, person, provider, lang, *, text_first=True):
    """A worker process of its own takes the job, is killed, and the dispatcher requeues it."""
    job = await person.send(SENT[lang])
    worker = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        "import sys; from tests.provider_turn import child; child(*sys.argv[1:])",
        provider.url,
        str(job),
        str(person.user),
        str(person.conversation),
        str(person.company or ""),
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        for _ in range(300):
            got = await person.seen(job)
            reached = got.said if text_first else provider.asked
            if reached or worker.returncode is not None:
                break
            await asyncio.sleep(0.1)
    finally:
        if worker.returncode is None:
            worker.send_signal(signal.SIGKILL)
        await worker.wait()
    got = await person.seen(job)
    assert (got.status, got.ends, got.hold[0]) == ("RUNNING", [], "RESERVED")
    assert bool(got.said) == text_first
    # The dispatcher finds the heartbeat gone and gives the job to another worker.
    async with pool.acquire() as conn:
        beat = await conn.fetchval("SELECT heartbeat_at FROM ai_jobs WHERE id = $1", job)
        [retried] = await PgJobs(conn).mark_retry(
            [job], utcnow() + timedelta(seconds=600), {job: beat}
        )
    assert retried["status"] == "RETRY"
    return job, got.said


async def _stopped(person, lang, monkeypatch):
    """A deploy: the running worker is cancelled and hands the job back, with no attempt counted."""
    job = await person.send(SENT[lang])
    with monkeypatch.context() as patch:
        patch.setattr(graph_module, "CHUNK_IDLE_TIMEOUT_S", 90.0)
        running = asyncio.create_task(person.work())
        for _ in range(300):
            if (await person.seen(job)).said or running.done():
                break
            await asyncio.sleep(0.05)
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running
    got = await person.seen(job)
    assert (got.status, got.attempts, got.ends, got.hold[0]) == ("QUEUED", 0, [], "RESERVED")
    assert got.said
    await person.queue.add(person.queue_name, job)
    return job, got.said


@pytest.mark.parametrize("kind", ["chat", "employer_ai"])
@pytest.mark.parametrize("lang", ["ko", "en"])
@pytest.mark.parametrize("how", ["killed", "stopped"])
async def test_a_second_run_says_it_starts_again_and_is_charged_once(
    pool, monkeypatch, kind, lang, how
):
    async with Provider(stalls(HALF[lang])) as provider:
        person = await chat(pool, provider.url, kind=kind)
        if how == "killed":
            job, half = await _killed(pool, person, provider, lang)
        else:
            job, half = await _stopped(person, lang, monkeypatch)
        provider.then(answer())
        assert await asyncio.wait_for(person.work(), 40) == "done"
        got = await person.seen(job)
    assert got.said == f"{half}\n\n{RESTART[lang]}\n\n{ANSWER}"
    assert (got.status, got.ends, got.hold, got.balance) == (
        "DONE",
        ["done"],
        ("SETTLED", COST),
        GRANT - COST,
    )
    assert person.svc.messages[-1].text == ANSWER


@pytest.mark.parametrize("kind", ["chat", "employer_ai"])
async def test_a_second_run_after_no_text_adds_nothing(pool, kind):
    async with Provider(SILENT) as provider:
        person = await chat(pool, provider.url, kind=kind)
        job, _ = await _killed(pool, person, provider, "ko", text_first=False)
        provider.then(answer())
        assert await asyncio.wait_for(person.work(), 40) == "done"
        got = await person.seen(job)
    assert got.said == ANSWER


@pytest.mark.parametrize("kind", ["chat", "employer_ai"])
@pytest.mark.parametrize("lang", ["ko", "en"])
@pytest.mark.parametrize("second", ["refused", "cut-off"])
async def test_a_second_run_that_fails_says_it_starts_again_once(
    pool, monkeypatch, kind, lang, second
):
    async with Provider(stalls(HALF[lang])) as provider:
        person = await chat(pool, provider.url, kind=kind)
        job, half = await _stopped(person, lang, monkeypatch)
        provider.then(status(500) if second == "refused" else drops(HALF[lang]))
        assert await asyncio.wait_for(person.work(), 40) == "failed"
        got = await person.seen(job)
    starts = f"{half}\n\n{RESTART[lang]}\n\n"
    assert got.said.startswith(starts)
    assert got.said.count(RESTART[lang]) == 1
    stored = person.svc.messages[-1].text
    assert got.said == starts + stored
    assert stored == FAILED[lang] if second == "refused" else stored.endswith("\n\n" + CUT[lang])


async def _open_circuit(pool, url, redis):
    for _ in range(FAIL_THRESHOLD):
        await _turn(await chat(pool, url, redis=redis), SENT["ko"])
    assert await ProviderCircuit(redis).is_open("OPENAI")
    await pool.execute("DELETE FROM provider_blocks")


@pytest.mark.parametrize("kind", ["chat", "employer_ai"])
@pytest.mark.parametrize("lang", ["ko", "en"])
async def test_a_message_held_behind_a_refused_key_fails_after_the_limit(
    pool, monkeypatch, kind, lang
):
    redis = FakeRedis(decode_responses=True)
    async with Provider(status(401)) as provider:
        await _open_circuit(pool, provider.url, redis)
        person = await chat(pool, provider.url, kind=kind, redis=redis)
        job = await person.send(SENT[lang])
        asked = len(provider.asked)
        assert await person.work() == "delayed"
        await person.queue.add(person.queue_name, job)
        assert await person.work() == "delayed"
        held = await person.seen(job)
        assert (held.status, held.ends, held.hold[0]) == ("QUEUED", [], "RESERVED")
        assert len(provider.asked) == asked
        monkeypatch.setattr(circuit, "HOLD_LIMIT_S", 0)
        await person.queue.add(person.queue_name, job)
        assert await person.work() == "failed"
        got = await person.seen(job)
        assert (got.status, got.said, got.ends) == ("FAILED", FAILED[lang], ["error"])
        assert (got.hold, got.balance) == (("RELEASED", 0), GRANT)
        await ProviderCircuit(redis).close("OPENAI")
        await _sends_again(person, provider, SENT[lang])


async def test_the_limit_is_two_minutes_and_a_busy_queue_is_not_counted(pool):
    assert circuit.HOLD_LIMIT_S == 120
    redis = FakeRedis(decode_responses=True)
    async with Provider(answer()) as provider:
        person = await chat(pool, provider.url, redis=redis)
        job = await person.send()
        person.worker.user_slots = 0
        assert await person.work() == "delayed"
        later = utcnow() + timedelta(seconds=600)
        assert not await ProviderCircuit(redis).waited_too_long(job, later)
