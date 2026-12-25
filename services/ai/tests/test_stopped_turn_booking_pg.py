"""The booking of a turn's model calls on a real Postgres, through the real callback and gate: every call of a turn that
ends or is stopped once, nothing of a try that was requeued. Runs with BILLING_PG_URL and skips elsewhere."""
from __future__ import annotations

import asyncio
import json
from uuid import uuid4

import httpx
import pytest
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, LLMResult

from app.db import DB
from app.domain import entities as ent
from app.domain.errors import DomainError
from app.domain.services.usage_rows import usage_row_id
from app.framework.llm import AiUsageCallback
from app.harness.model import GateModel, settle_turn
from app.infrastructure.store_ai import AiUsageStore
from app.infrastructure.store_chat_jobs import ChatJobStore
from app.queue.credits import close_each
from app.queue.pg_jobs import PgJobs
from tests.credit_helpers import NOW, available, grant, job, settle, write_offs
from tests.permits import PERMIT
from tests.test_turn_charge_pg import (
    DEEPSEEK,
    GRANT,
    _Books,
    _OpenRouter,
    _Real,
    _say,
    _usage,
)

pytestmark = pytest.mark.usefixtures("at_once")

FIRST, SECOND = _usage(1_000, 100, None), _usage(2_000, 200, None)


def _charge(*calls) -> int:
    """The table price of (input, output) calls, as the turn's one row rounds it."""
    return ent.credits_for(sum(
        ent.model_cost_micro(DEEPSEEK, {"input_tokens": i, "output_tokens": o}) for i, o in calls))


class _Gate(_Real):
    def _levers_config(self):
        from app.config import Config
        return Config(managed_ai_key="k", ai_base_url="http://llm.test")

    async def check(self, user_id, ai):
        """The plan check is not what is tested."""


async def _turn(pool, user, *script, books=None, hold=10_000, jid=None):
    jid = jid or await job(pool, user, hold, 0)
    gate = _Gate(pool, books or _Books())
    model = GateModel(gate, user, ent.AiOptions(provider="OPENAI", model=DEEPSEEK, effort="LOW"), jid, {},
                      http_async_client=httpx.AsyncClient(transport=_OpenRouter(*script)))
    model.permit = lambda: PERMIT
    return gate, model, jid


async def _status(pool, jid, status):
    await pool.execute("UPDATE ai_jobs SET status = $2 WHERE id = $1", jid, status)


async def _close(pool, jid, status="CANCELLED"):
    row = await pool.fetchrow(
        "SELECT job_id, user_id, company_id, $2::text AS status FROM credit_reservations WHERE job_id = $1", jid, status)
    async with pool.acquire() as conn:
        await close_each(conn, [row], NOW)


async def _end(gate, model, ok=False):
    await settle_turn(gate, model.turn, ok)
    await asyncio.sleep(0)
    if gate.late:
        await gate.late


async def _booked(pool, user):
    return tuple(await pool.fetchrow(
        "SELECT COALESCE(SUM(input_tokens), 0)::int, COALESCE(SUM(output_tokens), 0)::int,"
        " COALESCE(SUM(cost_micro_credits), 0)::int FROM ai_usage WHERE user_id = $1 AND status = 'SETTLED'", user))


async def _settled_micro(pool, jid):
    return await pool.fetchval("SELECT settled_micro FROM credit_reservations WHERE job_id = $1", jid)


async def _new(credit_db, amount=GRANT):
    pool, new_user, _ = credit_db
    user = await new_user()
    await grant(pool, amount, user=user)
    return pool, user


BOTH = (3_000, 300, _charge((1_000, 100), (2_000, 200)))


async def test_a_turn_that_ends_is_booked_once(credit_db):
    pool, user = await _new(credit_db)
    gate, model, jid = await _turn(pool, user, FIRST, SECOND)
    await _say(model)
    await _say(model)
    assert await _booked(pool, user) == BOTH
    await _end(gate, model, ok=True)
    await _status(pool, jid, "DONE")
    await settle(pool, jid)
    assert await _booked(pool, user) == BOTH
    assert await available(pool, user) == GRANT - BOTH[2]


async def test_a_stopped_turn_is_booked_once_also_when_stopped_twice(credit_db, caplog):
    pool, user = await _new(credit_db)
    gate, model, jid = await _turn(pool, user, FIRST, SECOND)
    await _say(model)
    await _say(model)
    await _status(pool, jid, "CANCELLED")
    await _status(pool, jid, "CANCELLED")
    with caplog.at_level("INFO"):
        await _end(gate, model)
    assert f"job closed: job {jid}" in caplog.text
    await _close(pool, jid)
    await _close(pool, jid)
    assert await _booked(pool, user) == BOTH
    assert await _settled_micro(pool, jid) == BOTH[2]
    assert await available(pool, user) == GRANT - BOTH[2]


async def test_a_call_that_ends_after_the_stop_is_booked_once(credit_db):
    pool, user = await _new(credit_db)
    gate, model, jid = await _turn(pool, user, FIRST, SECOND)
    await _say(model)
    await _status(pool, jid, "CANCELLED")
    await _say(model)
    await _end(gate, model)
    await _close(pool, jid)
    assert await _booked(pool, user) == BOTH
    assert await available(pool, user) == GRANT - BOTH[2]


@pytest.mark.parametrize("record", [{"total_cost": None, "native_tokens_prompt": 2_000, "native_tokens_completion": 200}, None])
async def test_a_call_cut_by_the_stop_is_booked_with_the_providers_number(credit_db, record):
    pool, user = await _new(credit_db)
    gate, model, jid = await _turn(pool, user, FIRST, None, books=_Books(record))
    await _say(model)
    with pytest.raises(DomainError):
        await _say(model)
    # Two turns' request ids must differ in the shared database.
    model.turn["unreported"] = {f"gen-{jid}": DEEPSEEK}
    await _status(pool, jid, "CANCELLED")
    await _end(gate, model)
    await _close(pool, jid)
    want = BOTH if record else (1_000, 100, _charge((1_000, 100)))
    assert await _booked(pool, user) == want


async def _second_try(pool, user, jid):
    await _status(pool, jid, "RUNNING")
    return await _turn(pool, user, _usage(500, 50, None), jid=jid)


async def test_only_the_try_that_ends_the_job_is_booked(credit_db):
    pool, user = await _new(credit_db)
    gate, model, jid = await _turn(pool, user, FIRST)
    await _say(model)
    await _status(pool, jid, "QUEUED")
    gate, model, _ = await _second_try(pool, user, jid)
    await _say(model)
    await _end(gate, model, ok=True)
    await _status(pool, jid, "DONE")
    await settle(pool, jid)
    assert await _booked(pool, user) == (500, 50, _charge((500, 50)))


async def test_a_row_reserved_twice_is_still_written_by_the_next_try(credit_db):
    pool, user = await _new(credit_db)
    gate, model, jid = await _turn(pool, user, None)
    with pytest.raises(DomainError):
        await _say(model)
    await _end(gate, model)
    for script in (FIRST, _usage(500, 50, None)):
        gate, model, _ = await _turn(pool, user, script, jid=jid)
        await _say(model)
    assert await _booked(pool, user) == (500, 50, _charge((500, 50)))


@pytest.mark.parametrize("status", ["QUEUED", "RETRY", "RUNNING"])
async def test_a_cut_call_left_over_is_free_while_the_job_runs_or_waits(credit_db, status):
    pool, user = await _new(credit_db)
    record = {"total_cost": 0.000186, "native_tokens_prompt": 8, "native_tokens_completion": 153}
    gate, model, jid = await _turn(pool, user, None, books=_Books(record))
    with pytest.raises(DomainError):
        await _say(model)
    model.turn["unreported"] = {f"gen-{jid}": DEEPSEEK}
    await _status(pool, jid, status)
    await _end(gate, model)
    assert await _booked(pool, user) == (0, 0, 0)


async def test_what_a_lost_worker_wrote_is_booked_once_at_the_close(credit_db):
    pool, user = await _new(credit_db)
    _gate, model, jid = await _turn(pool, user, FIRST, SECOND)
    await _say(model)
    await _say(model)
    await _status(pool, jid, "CANCELLED")
    await _close(pool, jid)
    await _close(pool, jid)
    assert await _booked(pool, user) == BOTH
    assert await _settled_micro(pool, jid) == BOTH[2]


async def test_calls_that_end_at_the_same_moment_are_all_in_the_total(credit_db):
    pool, user = await _new(credit_db)
    for _ in range(20):
        jid = await job(pool, user, 1_000, 0)
        gate = _Gate(pool, _Books())
        row = await gate._reserve(user, ent.AiOptions(provider="OPENAI", model=DEEPSEEK, effort="LOW"), "s", "hi", jid)
        turn: dict = {}
        ends = []
        for i, o in ((1_000, 100), (2_000, 200)):
            callback = AiUsageCallback(gate.usage, user, jid, row.id, row.generation, release_on_error=False,
                                       model=DEEPSEEK, turn=turn)
            message = AIMessage(content="", usage_metadata={"input_tokens": i, "output_tokens": o, "total_tokens": i + o})
            ends.append(callback.on_llm_end(LLMResult(generations=[[ChatGeneration(message=message)]]), run_id=uuid4()))
        await asyncio.gather(*ends)
        got = await pool.fetchrow("SELECT input_tokens, output_tokens, cost_micro_credits FROM ai_usage WHERE id = $1", row.id)
        assert tuple(got) == BOTH


async def test_a_stopped_turn_above_the_balance_is_written_off(credit_db):
    pool, user = await _new(credit_db, 1_000)
    gate, model, jid = await _turn(pool, user, FIRST, SECOND, hold=1_000)
    # No hold check before a call, as for the closing answer: the calls go past the balance.
    model.max_tokens = 100
    await _say(model)
    await _say(model)
    await _status(pool, jid, "CANCELLED")
    await _end(gate, model)
    await _close(pool, jid)
    assert await write_offs(pool, "user_id", user) == [BOTH[2] - 1_000]
    assert await available(pool, user) == 0


async def test_a_blank_answer_stays_free(credit_db):
    pool, user = await _new(credit_db)
    gate, model, jid = await _turn(pool, user, FIRST, SECOND)
    await _say(model)
    await _say(model)
    await _end(gate, model)
    await pool.execute("UPDATE ai_jobs SET status = 'FAILED', error = $2 WHERE id = $1",
                       jid, json.dumps({"details": {"cause": "EMPTY_REPLY"}}))
    await _close(pool, jid, "FAILED")
    assert await available(pool, user) == GRANT


async def test_a_retry_the_person_asked_for_writes_over_the_failed_try(credit_db):
    pool, user = await _new(credit_db)
    gate, model, jid = await _turn(pool, user, FIRST)
    await _say(model)
    await _end(gate, model)
    await _status(pool, jid, "FAILED")
    await _close(pool, jid, "FAILED")
    await pool.execute(
        "UPDATE credit_reservations SET status = 'RESERVED', settled_micro = NULL WHERE job_id = $1", jid)
    gate, model, _ = await _second_try(pool, user, jid)
    await _say(model)
    assert await _booked(pool, user) == (500, 50, _charge((500, 50)))


async def _requeue(pool, jid):
    await ChatJobStore(DB(pool)).worker_release(jid, NOW)


async def _lost_try(credit_db):
    """A try that booked one call and was requeued by us."""
    pool, user = await _new(credit_db)
    gate, model, jid = await _turn(pool, user, FIRST)
    await _say(model)
    await _status(pool, jid, "RUNNING")
    await _requeue(pool, jid)
    return pool, user, gate, model, jid


async def _late(gate, model, jid, request_id):
    await gate._charge_late(
        model.user_id, jid, request_id, DEEPSEEK, {"input_tokens": 1_000, "output_tokens": 100},
        usage_id=model.turn["usage_id"], generation=model.turn["usage_generation"])


ONE = (500, 50, _charge((500, 50)))


@pytest.mark.parametrize("next_try", [False, True])
async def test_a_lost_try_is_free_when_stopped_before_anything_more_is_booked(credit_db, next_try):
    pool, user, _, _, jid = await _lost_try(credit_db)
    if next_try:
        await _second_try(pool, user, jid)
    await _status(pool, jid, "CANCELLED")
    await _close(pool, jid)
    assert await _booked(pool, user) == (0, 0, 0)
    assert await available(pool, user) == GRANT


async def test_after_a_lost_try_only_the_try_that_finishes_is_booked(credit_db):
    pool, user, _, _, jid = await _lost_try(credit_db)
    gate, model, _ = await _second_try(pool, user, jid)
    await _say(model)
    await _end(gate, model, ok=True)
    await _status(pool, jid, "DONE")
    await settle(pool, jid)
    assert await _booked(pool, user) == ONE


@pytest.mark.parametrize("status", ["DONE", "CANCELLED"])
async def test_a_late_call_of_a_lost_try_is_not_charged(credit_db, status):
    pool, user, old_gate, old, jid = await _lost_try(credit_db)
    _gate, model, _ = await _second_try(pool, user, jid)
    await _say(model)
    await _status(pool, jid, status)
    await _late(old_gate, old, jid, f"lost-{jid}")
    assert await _booked(pool, user) == ONE


async def test_a_cut_call_of_a_done_turn_is_charged_once(credit_db):
    pool, user = await _new(credit_db)
    gate, model, jid = await _turn(pool, user, FIRST)
    await _say(model)
    await _end(gate, model, ok=True)
    await _status(pool, jid, "DONE")
    await settle(pool, jid)
    await _late(gate, model, jid, f"cut-{jid}")
    await _late(gate, model, jid, f"cut-{jid}")
    assert await _booked(pool, user) == (2_000, 200, 2 * _charge((1_000, 100)))


async def test_a_job_whose_worker_is_lost_for_the_last_time_is_free(credit_db):
    pool, user = await _new(credit_db)
    _gate, model, jid = await _turn(pool, user, FIRST)
    await _say(model)
    await pool.execute("UPDATE ai_jobs SET status = 'RUNNING', attempts = max_attempts - 1 WHERE id = $1", jid)
    async with pool.acquire() as conn:
        moved = await PgJobs(conn).mark_retry([jid], NOW)
    assert [row["status"] for row in moved] == ["DEAD"]
    assert await _booked(pool, user) == (0, 0, 0)
    assert await available(pool, user) == GRANT


async def test_a_late_call_after_a_blank_answer_is_not_charged(credit_db):
    pool, user = await _new(credit_db)
    gate, model, jid = await _turn(pool, user, FIRST)
    await _say(model)
    await _end(gate, model)
    await pool.execute("UPDATE ai_jobs SET status = 'FAILED', error = $2 WHERE id = $1",
                       jid, json.dumps({"details": {"cause": "EMPTY_REPLY"}}))
    await _close(pool, jid, "FAILED")
    await _late(gate, model, jid, f"blank-{jid}")
    assert await available(pool, user) == GRANT


@pytest.mark.parametrize("way", ["hold", "forward", "fail"])
async def test_every_other_way_back_to_the_queue_empties_the_row(credit_db, way):
    pool, user = await _new(credit_db)
    _gate, model, jid = await _turn(pool, user, FIRST)
    await _say(model)
    await _status(pool, jid, "RUNNING")
    store = ChatJobStore(DB(pool))
    if way == "hold":
        await store.worker_hold(jid, NOW, NOW)
    elif way == "forward":
        await store.worker_forward(jid, "q:chat", NOW)
    else:
        assert (await store.worker_fail(jid, json.dumps({"message": "x"}), NOW))["status"] == "RETRY"
    assert await _booked(pool, user) == (0, 0, 0)


async def test_a_job_that_dies_of_its_own_error_keeps_its_booking(credit_db):
    pool, user = await _new(credit_db)
    _gate, model, jid = await _turn(pool, user, FIRST)
    await _say(model)
    await pool.execute("UPDATE ai_jobs SET status = 'RUNNING', attempts = max_attempts - 1 WHERE id = $1", jid)
    assert (await ChatJobStore(DB(pool)).worker_fail(jid, json.dumps({"message": "x"}), NOW))["status"] == "DEAD"
    assert await _booked(pool, user) == (1_000, 100, _charge((1_000, 100)))


async def _own_row(pool, user, jid, purpose, tokens):
    """A row of its own beside the turn row, as a web search or the fit judge writes it."""
    await _status(pool, jid, "RUNNING")
    await AiUsageStore(DB(pool)).create_for_job(ent.AiUsage(
        id=usage_row_id(jid, purpose), user_id=user, provider="OPENAI", model=DEEPSEEK, managed=True,
        input_tokens=tokens, output_tokens=tokens, cost_micro_credits=tokens,
        status=ent.USAGE_SETTLED, created_at=NOW), jid)


async def _browser_row(pool, user, jid):
    await pool.execute(
        "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens,"
        " cost_micro_credits, status, created_at, source, job_id)"
        " VALUES ($1, $2, 'CLOUDFLARE', 'browser', true, 0, 0, 25, 'SETTLED', $3, 'browser', $4)",
        uuid4(), user, NOW, jid)


async def test_the_search_and_fit_rows_of_a_lost_try_are_free_and_the_browser_row_stays(credit_db):
    pool, user = await _new(credit_db)
    jid = await job(pool, user, 10_000, 0)
    await _own_row(pool, user, jid, "meter:search", 7)
    await _own_row(pool, user, jid, "fit:1", 9)
    await _browser_row(pool, user, jid)
    await _requeue(pool, jid)
    await _status(pool, jid, "CANCELLED")
    await _close(pool, jid)
    assert await _booked(pool, user) == (0, 0, 25)
    assert await available(pool, user) == GRANT - 25


async def test_only_the_search_of_the_next_try_is_charged(credit_db):
    pool, user = await _new(credit_db)
    jid = await job(pool, user, 10_000, 0)
    await _own_row(pool, user, jid, "meter:search", 7)
    await _requeue(pool, jid)
    await _own_row(pool, user, jid, "meter:search", 3)
    await _status(pool, jid, "DONE")
    await settle(pool, jid)
    assert await _booked(pool, user) == (3, 3, 3)
    assert await available(pool, user) == GRANT - 3


async def test_a_job_of_another_type_keeps_its_rows(credit_db):
    pool, user = await _new(credit_db)
    jid = await job(pool, user, 10_000, 0)
    await pool.execute("UPDATE ai_jobs SET type = 'ingest' WHERE id = $1", jid)
    await _own_row(pool, user, jid, "meter:search", 7)
    await _requeue(pool, jid)
    assert await _booked(pool, user) == (7, 7, 7)
