"""The end of a turn on a real Postgres: one charge, no hold left and no balance below zero, whatever OpenRouter
reports and whenever. Runs with BILLING_PG_URL (see test_credits_settle_pg) and skips elsewhere."""
from __future__ import annotations

import asyncio

import httpx
import pytest

from app.db import DB
from app.domain import entities as ent
from app.domain.services import ai as ai_service
from app.domain.services.ai import AIGate
from app.harness.model import settle_turn
from app.queue.dispatcher import PgJobs
from tests.test_credits_settle_pg import NOW, available, grant, job, pg, settle, write_offs  # noqa: F401 (pg: fixture)
from tests.test_reported_cost import DEEPSEEK, _say, _turn, _usage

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
        self.books, self.late = books, None

    async def charge_unreported(self, turn, transport=None):
        self.late = asyncio.current_task()
        await super().charge_unreported(turn, httpx.MockTransport(self.books))


@pytest.fixture(autouse=True)
def _at_once(monkeypatch):
    monkeypatch.setenv("QUEUE_BACKEND", "redis")
    monkeypatch.setattr(ai_service, "_RECORD_DELAYS_S", (0, 0, 0, 0))


async def _answered(pool, user, *script, books=None, hold=10_000):
    """A turn whose requests went as the script says, with its job's hold and its usage row open."""
    jid = await job(pool, user, hold, 0)
    gate = _Real(pool, books or _Books())
    ai = ent.AiOptions(provider="OPENAI", model=DEEPSEEK, effort="LOW")
    row = await gate._reserve(user, ai, "system", "hi", jid)
    _fake, _router, model = _turn(DEEPSEEK, *script)
    for step in script:
        if step is None:
            with pytest.raises(Exception):  # noqa: B017
                await _say(model)
        else:
            await _say(model)
    model.turn.update(usage_id=row.id, usage_generation=row.generation, owner=(user, jid))
    return gate, model.turn, jid


async def _end(pool, gate, turn, jid):
    await settle_turn(gate, turn, True)
    await pool.execute("UPDATE ai_jobs SET status = 'DONE' WHERE id = $1", jid)
    await settle(pool, jid)
    await asyncio.sleep(0)
    if gate.late:
        await gate.late


async def _open_holds(pool, user):
    return await pool.fetchval(
        "SELECT (SELECT count(*) FROM credit_reservations WHERE user_id = $1 AND status = 'RESERVED')"
        " + (SELECT count(*) FROM ai_usage WHERE user_id = $1 AND status = 'RESERVED')", user)


async def test_a_turn_whose_cost_never_comes_is_charged_once_by_the_table(pg):  # noqa: F811
    pool, new_user, _ = pg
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
async def test_a_cost_that_comes_late_is_charged_once(pg, record, late):  # noqa: F811
    pool, new_user, _ = pg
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


async def test_a_cut_request_openrouter_never_records_leaves_no_hold(pg):  # noqa: F811
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, GRANT, user=user)
    gate, turn, jid = await _answered(pool, user, _usage(100, 10, 0.001), None)
    await _end(pool, gate, turn, jid)
    # Nobody knows its tokens, so there is nothing to look up in the table: only the first request is charged.
    assert await available(pool, user) == GRANT - 2_500
    assert await _open_holds(pool, user) == 0


async def test_two_turns_of_one_user_that_end_together_are_both_charged_once(pg):  # noqa: F811
    pool, new_user, _ = pg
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


async def test_two_turns_that_end_together_share_what_is_left_of_the_balance(pg):  # noqa: F811
    pool, new_user, _ = pg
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


async def test_a_real_cost_above_the_balance_stops_at_zero(pg):  # noqa: F811
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 1_000, user=user)
    books = _Books(RECORD)
    gate, turn, jid = await _answered(pool, user, _usage(100, 10, 0.001), None, books=books, hold=1_000)
    turn["unreported"] = {f"gen-{jid}": DEEPSEEK}
    await _end(pool, gate, turn, jid)
    assert await write_offs(pool, "user_id", user) == [1_500]
    assert await available(pool, user) == 0
    assert await _open_holds(pool, user) == 0
