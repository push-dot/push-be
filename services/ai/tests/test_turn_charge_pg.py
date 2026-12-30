"""The end of a turn on a real Postgres: one charge, no hold left and no balance below zero, whatever OpenRouter
reports and whenever. Runs with BILLING_PG_URL (see test_credits_settle_pg) and skips elsewhere."""
from __future__ import annotations

import asyncio
from uuid import uuid4

import httpx
import pytest

from app.db import DB
from app.domain import entities as ent
from app.domain.errors import DomainError
from app.domain.services.ai import AIGate
from app.framework import tasks
from app.harness.model import GateModel, settle_turn
from app.queue.pg_jobs import PgJobs
from tests.credit_helpers import NOW, available, grant, job, settle, write_offs
from tests.permits import PERMIT
from tests.test_reported_cost import DEEPSEEK, SONNET, _Gate, _OpenRouter, _say, _turn, _usage

pytestmark = pytest.mark.usefixtures("at_once")
GRANT = 100_000
RECORD = {"total_cost": 0.000186, "native_tokens_prompt": 8, "native_tokens_completion": 153}


class _Books:
    """OpenRouter's record of a request: `misses` times not there yet, then the record (None: never)."""

    def __init__(self, record=None, misses=0):
        self.record, self.misses, self.asked = record, misses, 0

    def __call__(self, _request):
        self.asked += 1
        if self.record is None or self.asked <= self.misses:
            return httpx.Response(404, json={})
        return httpx.Response(200, json={"data": self.record})


class _Real(AIGate):
    """The real gate; settle_turn starts its late charge, which reads `books`."""

    def __init__(self, pool, books):
        super().__init__(DB(pool), "k", None)
        self.books, self.late, self.closed = books, None, None

    async def charge_unreported(self, turn, transport=None, known=None):
        self.late = asyncio.current_task()
        if self.closed:
            await self.closed.wait()
        await super().charge_unreported(turn, httpx.MockTransport(self.books), known)


async def _answered(pool, user, *script, books=None, hold=10_000):
    """A turn whose requests went as the script says, with its job's hold and its usage row open."""
    jid = await job(pool, user, hold, 0)
    gate = _Real(pool, books or _Books())
    ai = ent.AiOptions(provider="OPENAI", model=DEEPSEEK, effort="LOW")
    row = await gate._reserve(user, ai, "system", "hi", jid)
    _fake, _router, model = _turn(DEEPSEEK, *script)
    for step in script:
        if step is None:
            with pytest.raises(DomainError):
                await _say(model)
        else:
            await _say(model)
    model.turn.update(usage_id=row.id, usage_generation=row.generation, owner=(user, jid))
    return gate, model.turn, jid


async def _end(pool, gate, turn, jid):
    # The late charge gives up on a job that stays open, so it starts once the job is closed, as its delays have it.
    gate.closed = asyncio.Event()
    await settle_turn(gate, turn, True)
    await pool.execute("UPDATE ai_jobs SET status = 'DONE' WHERE id = $1", jid)
    await settle(pool, jid)
    gate.closed.set()
    await asyncio.sleep(0)
    if gate.late:
        await gate.late


async def _open_holds(pool, user):
    return await pool.fetchval(
        "SELECT (SELECT count(*) FROM credit_reservations WHERE user_id = $1 AND status = 'RESERVED')"
        " + (SELECT count(*) FROM ai_usage WHERE user_id = $1 AND status = 'RESERVED')", user)


async def test_a_turn_whose_cost_never_comes_is_charged_once_by_the_table(credit_db):
    pool, new_user, _ = credit_db
    user = await new_user()
    await grant(pool, GRANT, user=user)
    gate, turn, jid = await _answered(pool, user, _usage(1_000, 100, None))
    await _end(pool, gate, turn, jid)
    # (1,000 x 0.45 + 100 x 1.8) x 2.5
    assert await available(pool, user) == GRANT - 1_575
    assert await _open_holds(pool, user) == 0
    # The worker's settle again and the dispatcher's pass over finished jobs.
    await settle(pool, jid)
    async with pool.acquire() as conn:
        await PgJobs(conn).reconcile_credits(NOW)
    assert await available(pool, user) == GRANT - 1_575


@pytest.mark.parametrize(("record", "late"), [
    (RECORD, 465),
    # The record comes without a cost: the table, (8 x 0.45 + 153 x 1.8) x 2.5.
    ({**RECORD, "total_cost": None}, 698),
])
async def test_a_cost_that_comes_late_is_charged_once(credit_db, record, late):
    pool, new_user, _ = credit_db
    user = await new_user()
    await grant(pool, GRANT, user=user)
    books = _Books(record, misses=2)
    gate, turn, jid = await _answered(pool, user, _usage(100, 10, 0.001), None, books=books)
    # Two turns' ids must differ in the shared database, so the request gets this job's name.
    turn["unreported"] = {f"gen-{jid}": DEEPSEEK}
    again = {**turn, "unreported": dict(turn["unreported"])}
    await _end(pool, gate, turn, jid)
    assert books.asked == 3
    assert await available(pool, user) == GRANT - 2_500 - late
    await gate.charge_unreported(again)
    assert await available(pool, user) == GRANT - 2_500 - late
    assert await _open_holds(pool, user) == 0


def _after_first_try(monkeypatch, gate, then):
    """Counts the late charge's tries and runs `then` right after the first one."""
    tries, charge = [], gate._charge_late

    async def counted(*args, **kwargs):
        later = await charge(*args, **kwargs)
        tries.append(later)
        if len(tries) == 1:
            await then()
        return later

    monkeypatch.setattr(gate, "_charge_late", counted)
    return tries


async def _cut(pool, user, books):
    await grant(pool, GRANT, user=user)
    gate, turn, jid = await _answered(pool, user, _usage(100, 10, 0.001), None, books=books)
    turn["unreported"] = {f"gen-{jid}": DEEPSEEK}
    return gate, turn, jid


async def test_a_cost_known_while_the_job_is_still_closing_is_charged_at_the_next_try(
        credit_db, monkeypatch):
    pool, new_user, _ = credit_db
    user, books = await new_user(), _Books(RECORD)
    gate, turn, jid = await _cut(pool, user, books)

    async def close():
        await pool.execute("UPDATE ai_jobs SET status = 'DONE' WHERE id = $1", jid)
        await settle(pool, jid)

    tries = _after_first_try(monkeypatch, gate, close)
    # The turn's reported usage is booked first; the late charge of the cut request is then called by hand.
    await settle_turn(gate, {**turn, "unreported": {}}, True)
    await gate.charge_unreported(turn)
    assert (len(tries), books.asked, turn["unreported"]) == (2, 1, {})
    assert await available(pool, user) == GRANT - 2_500 - 465


async def test_a_usage_after_a_cut_stream_is_charged_once_the_job_has_closed(
        credit_db, monkeypatch):
    pool, new_user, _ = credit_db
    user, books = await new_user(), _Books(RECORD)
    gate, turn, jid = await _cut(pool, user, books)

    async def close():
        await pool.execute("UPDATE ai_jobs SET status = 'DONE' WHERE id = $1", jid)
        await settle(pool, jid)

    tries = _after_first_try(monkeypatch, gate, close)
    await settle_turn(gate, {**turn, "unreported": {}}, True)
    ai = ent.AiOptions(provider="OPENAI", model=DEEPSEEK, effort="LOW")
    late = GateModel(gate, user, ai, jid, turn)._late()

    await late(f"gen-{jid}", DEEPSEEK, {"input_tokens": 8, "output_tokens": 153})
    await asyncio.gather(*tasks.running("ai.charge_unreported"))

    # The usage is known, so OpenRouter is not asked. The table: (8 x 0.45 + 153 x 1.8) x 2.5.
    assert (len(tries), books.asked) == (2, 0)
    assert await available(pool, user) == GRANT - 2_500 - 698


@pytest.mark.parametrize(("status", "expected_tries"), [("RUNNING", 4), ("QUEUED", 1), ("RETRY", 1)])
async def test_a_job_that_never_closes_is_not_charged(
        credit_db, monkeypatch, status, expected_tries):
    pool, new_user, _ = credit_db
    user, books = await new_user(), _Books(RECORD)
    gate, turn, jid = await _cut(pool, user, books)
    await pool.execute("UPDATE ai_jobs SET status = $2 WHERE id = $1", jid, status)

    async def nothing():
        pass

    tries = _after_first_try(monkeypatch, gate, nothing)
    await gate.charge_unreported(turn)
    assert (len(tries), books.asked) == (expected_tries, 1)
    assert await pool.fetchval(
        "SELECT count(*) FROM ai_usage WHERE user_id = $1 AND input_tokens = 8", user) == 0


async def test_a_cut_request_openrouter_never_records_leaves_no_hold(credit_db):
    pool, new_user, _ = credit_db
    user = await new_user()
    await grant(pool, GRANT, user=user)
    gate, turn, jid = await _answered(pool, user, _usage(100, 10, 0.001), None)
    await _end(pool, gate, turn, jid)
    # Nobody knows its tokens, so there is nothing to look up in the table: only the first request is charged.
    assert await available(pool, user) == GRANT - 2_500
    assert await _open_holds(pool, user) == 0


async def test_two_turns_of_one_user_that_end_together_are_both_charged_once(credit_db):
    pool, new_user, _ = credit_db
    user = await new_user()
    await grant(pool, GRANT, user=user)
    turns = []
    for cost in (0.001, 0.002):
        gate, turn, jid = await _answered(pool, user, _usage(100, 10, cost), None, books=_Books(RECORD))
        turn["unreported"] = {f"gen-{jid}": DEEPSEEK}
        turns.append((gate, turn, jid))
    await asyncio.gather(*(_end(pool, *turn) for turn in turns))
    assert await available(pool, user) == GRANT - 2_500 - 5_000 - 2 * 465
    assert await _open_holds(pool, user) == 0


async def test_two_turns_that_end_together_share_what_is_left_of_the_balance(credit_db):
    pool, new_user, _ = credit_db
    user = await new_user()
    await grant(pool, 6_000, user=user)
    turns = []
    for _ in range(2):
        gate, turn, jid = await _answered(pool, user, _usage(100, 10, 0.002), None, books=_Books(RECORD), hold=3_000)
        turn["unreported"] = {f"gen-{jid}": DEEPSEEK}
        turns.append((gate, turn, jid))
    await asyncio.gather(*(_end(pool, *turn) for turn in turns))
    # 2 x 5,000 used and 2 x 465 late against 6,000.
    assert await available(pool, user) == 0
    assert await _open_holds(pool, user) == 0


async def test_a_real_cost_above_the_balance_stops_at_zero(credit_db):
    pool, new_user, _ = credit_db
    user = await new_user()
    await grant(pool, 1_000, user=user)
    books = _Books(RECORD)
    gate, turn, jid = await _answered(pool, user, _usage(100, 10, 0.001), None, books=books, hold=1_000)
    turn["unreported"] = {f"gen-{jid}": DEEPSEEK}
    await _end(pool, gate, turn, jid)
    assert await write_offs(pool, "user_id", user) == [1_500]
    assert await available(pool, user) == 0
    assert await _open_holds(pool, user) == 0


class _Short(_Gate):
    """The scripted gate with the real hold."""

    def __init__(self, pool):
        super().__init__()
        self.raise_hold = AIGate(DB(pool), "k", None).raise_hold


async def _with_left(pool, user, left, *script, name=DEEPSEEK):
    await grant(pool, left, user=user)
    jid = await job(pool, user, left, 0)
    model = GateModel(_Short(pool), user, ent.AiOptions(provider="OPENAI", model=name, effort="LOW"), jid, {},
                      http_async_client=httpx.AsyncClient(transport=_OpenRouter(*script)))
    model.permit = lambda: PERMIT
    return model, jid


async def test_a_covered_hold_opens_no_transaction_and_a_short_one_grows_to_1000(credit_db, monkeypatch):
    pool, new_user, _ = credit_db
    user = await new_user()
    await grant(pool, 1_000, user=user)
    jid = await job(pool, user, 100, 0)
    gate = AIGate(DB(pool), "k", None)
    runs = 0
    real = gate.db.run

    async def counted(work):
        nonlocal runs
        runs += 1
        return await real(work)

    monkeypatch.setattr(gate.db, "run", counted)
    assert await gate.raise_hold(jid, uuid4(), 1_000) is None
    assert runs == 1
    assert await pool.fetchval("SELECT amount_micro FROM credit_reservations WHERE job_id = $1", jid) == 1_000
    runs = 0
    assert await gate.raise_hold(jid, uuid4(), 300) is None
    assert runs == 0
    assert await pool.fetchval("SELECT amount_micro FROM credit_reservations WHERE job_id = $1", jid) == 1_000


async def test_a_free_user_with_20_000_left_gets_a_whole_normal_turn(credit_db):
    pool, new_user, _ = credit_db
    user = await new_user()
    # The dearest measured turn: a first request with nothing in the cache, then cached ones.
    script = [_usage(12_095, 54, 0.0036936), _usage(12_600, 120, 0.0009), _usage(13_100, 160, 0.0008)]
    model, jid = await _with_left(pool, user, 20_000, *script)
    for _ in script:
        await _say(model)
    assert ent.credits_for(model.turn["spent"]) == 13_484
    assert await pool.fetchval("SELECT amount_micro FROM credit_reservations WHERE job_id = $1", jid) == 20_000


async def test_a_turn_stops_when_less_than_the_floor_of_a_call_is_left(credit_db):
    pool, new_user, _ = credit_db
    user = await new_user()
    model, _jid = await _with_left(pool, user, 10_000, _usage(12_095, 54, 0.0031))
    await _say(model)
    with pytest.raises(DomainError) as refused:
        await _say(model)
    assert refused.value.details == {"reason": "BALANCE"}


async def test_a_claude_call_still_needs_its_worst_case(credit_db):
    pool, new_user, _ = credit_db
    user = await new_user()
    model, _jid = await _with_left(pool, user, 20_000, name=SONNET)
    with pytest.raises(DomainError):
        await _say(model)
