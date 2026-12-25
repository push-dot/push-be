"""Settle, release and admin retry keep the available balance at or above zero.

Runs on a migrated Postgres (BILLING_PG_URL, set by the CI test-db job) and skips elsewhere.
"""

import asyncio
import json
import os
import random
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import NAMESPACE_URL, uuid4, uuid5

import pytest

from app.claimctx import LostClaim
from app.db import DB
from app.domain.entities import AiUsage
from app.infrastructure.store_ai import AiUsageStore
from app.queue.admin import AdminJobs
from app.queue.credits import (ShortBalance, available_micro, charge_late, close_each, raise_hold, release_job,
                                settle_job)
from app.queue.dispatcher import PgJobs
from tests.permits import PERMIT

NOW = datetime(2026, 11, 9, 12, 0, tzinfo=timezone.utc)


@pytest.fixture
async def pg():
    url = os.environ.get("BILLING_PG_URL")
    if not url:
        pytest.skip("BILLING_PG_URL not set")
    asyncpg = pytest.importorskip("asyncpg")
    pool = await asyncpg.create_pool(url, min_size=1, max_size=4)
    users, companies = [], []

    async def user():
        uid = uuid4()
        await pool.execute(
            "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'email', $2, 'a')",
            uid, str(uid))
        users.append(uid)
        return uid

    async def company(member):
        cid = uuid4()
        await pool.execute("INSERT INTO companies (id, name) VALUES ($1, 'c')", cid)
        await pool.execute(
            "INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'ADMIN')", cid, member)
        companies.append(cid)
        return cid

    yield pool, user, company
    for cid in companies:
        await pool.execute("DELETE FROM billing_ledger WHERE company_id = $1", cid)
    for uid in users:
        await pool.execute("DELETE FROM ai_usage WHERE user_id = $1", uid)
        await pool.execute("DELETE FROM ai_jobs WHERE user_id = $1", uid)
        await pool.execute("DELETE FROM billing_ledger WHERE user_id = $1", uid)
        await pool.execute("DELETE FROM company_members WHERE user_id = $1", uid)
    for cid in companies:
        await pool.execute("DELETE FROM companies WHERE id = $1", cid)
    for uid in users:
        await pool.execute("DELETE FROM users WHERE id = $1", uid)
    await pool.close()


async def grant(pool, amount, user=None, company=None):
    await pool.execute(
        "INSERT INTO billing_ledger (id, user_id, company_id, type, amount_micro_credits, balance_after, reference_id) "
        "SELECT $1, $2, $3, 'PURCHASE', $4, COALESCE((SELECT balance_after FROM billing_ledger WHERE user_id = $2 "
        "ORDER BY seq DESC LIMIT 1), 0) + $4, $5", uuid4(), user, company, amount, "grant:" + str(uuid4()))


async def job(pool, user, reserve, used, *, company=None, status="RUNNING", reservation="RESERVED",
             error=None):
    jid = uuid4()
    await pool.execute(
        "INSERT INTO ai_jobs (id, type, queue, user_id, company_id, status, max_attempts, payload, "
        "error, updated_at) VALUES ($1, 'chat', 'q:chat', $2, $3, $4, 3, '{}', $5, $6)",
        jid, user, company, status, json.dumps(error) if error is not None else None,
        NOW - timedelta(hours=1))
    if reservation is not None:
        await pool.execute(
            "INSERT INTO credit_reservations (job_id, user_id, company_id, amount_micro, status) "
            "VALUES ($1, $2, $3, $4, $5)", jid, user, company, reserve, reservation)
    if used:
        await pool.execute(
            "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, "
            "cost_micro_credits, status, job_id) VALUES ($1, $2, 'OPENAI', 'm', true, 1, 1, $3, 'SETTLED', $4)",
            uuid4(), user, used, jid)
    return jid


async def write_offs(pool, owner_col, owner):
    return [int(r["amount_micro_credits"]) for r in await pool.fetch(
        f"SELECT amount_micro_credits FROM billing_ledger WHERE {owner_col} = $1 AND type = 'WRITE_OFF' ORDER BY seq",
        owner)]


async def use(pool, user, jid, used):
    await pool.execute(
        "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, "
        "cost_micro_credits, status, job_id) VALUES ($1, $2, 'OPENAI', 'm', true, 1, 1, $3, 'SETTLED', $4)",
        uuid4(), user, used, jid)


async def settle(pool, jid):
    async with pool.acquire() as conn:
        return await settle_job(conn, jid, NOW)


async def available(pool, user, company=None):
    async with pool.acquire() as conn:
        return await available_micro(conn, user, company)


@pytest.mark.asyncio
async def test_settle_writes_off_only_the_overrun_past_the_balance(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 150)
    assert await settle(pool, jid) == 0
    # 150 used against 80 held and 20 free: 50 is written off, not charged.
    assert await write_offs(pool, "user_id", user) == [50]
    assert await available(pool, user) == 0
    assert await settle(pool, jid) == 0
    assert await write_offs(pool, "user_id", user) == [50]


@pytest.mark.asyncio
async def test_settle_charges_an_overrun_the_balance_covers(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 1000, user=user)
    jid = await job(pool, user, 80, 150)
    await settle(pool, jid)
    assert await write_offs(pool, "user_id", user) == []
    assert await available(pool, user) == 850


@pytest.mark.asyncio
async def test_settle_caps_a_company_overrun(pg):
    pool, new_user, new_company = pg
    user = await new_user()
    company = await new_company(user)
    await grant(pool, 100, company=company)
    jid = await job(pool, user, 80, 300, company=company)
    await settle(pool, jid)
    assert await write_offs(pool, "company_id", company) == [200]
    assert await available(pool, user, company) == 0


@pytest.mark.asyncio
async def test_concurrent_overruns_of_one_owner_write_off_exactly_the_shortfall(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 200, user=user)
    jobs = [await job(pool, user, 50, 120) for _ in range(4)]
    await asyncio.gather(*(settle(pool, jid) for jid in jobs))
    # 480 used against 200 credits: 280 written off in total, whatever the order.
    assert sum(await write_offs(pool, "user_id", user)) == 280
    assert await available(pool, user) == 0


@pytest.mark.asyncio
async def test_reconcile_settles_a_finished_job_through_the_same_cap(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 150, status="DONE")
    async with pool.acquire() as conn:
        assert await PgJobs(conn).reconcile_credits(NOW) >= 1
    assert await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", jid) == "SETTLED"
    assert await write_offs(pool, "user_id", user) == [50]


@pytest.mark.asyncio
async def test_retry_reserves_again_only_when_the_balance_covers_it(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    await job(pool, user, 70, 0)
    dead = await job(pool, user, 50, 0, status="DEAD", reservation="RELEASED")
    async with pool.acquire() as conn:
        with pytest.raises(ShortBalance):
            await AdminJobs(conn).retry(dead, NOW)
    # Nothing changed: the job stays DEAD and its hold released, so the balance cannot go below zero.
    assert await pool.fetchval("SELECT status FROM ai_jobs WHERE id = $1", dead) == "DEAD"
    assert await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", dead) == "RELEASED"
    assert await pool.fetchval("SELECT count(*) FROM outbox WHERE job_id = $1", dead) == 0
    assert await available(pool, user) == 30
    await grant(pool, 20, user=user)
    async with pool.acquire() as conn:
        assert await AdminJobs(conn).retry(dead, NOW) is True
    assert await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", dead) == "RESERVED"
    assert await available(pool, user) == 0


async def release_directly(pool, jid):
    async with pool.acquire() as conn:
        await release_job(conn, jid, NOW)


async def release_by_reconcile(pool, jid):
    async with pool.acquire() as conn:
        await PgJobs(conn).reconcile_credits(NOW)


async def release_by_lost_heartbeat(pool, jid):
    await pool.execute("UPDATE ai_jobs SET status = 'RUNNING', attempts = max_attempts - 1 WHERE id = $1", jid)
    async with pool.acquire() as conn:
        assert (await PgJobs(conn).mark_retry([jid], NOW))[0]["status"] == "DEAD"


@pytest.mark.asyncio
@pytest.mark.parametrize("status,release", [
    ("FAILED", release_directly), ("CANCELLED", release_directly), ("FAILED", release_by_reconcile),
    ("DEAD", release_by_reconcile), ("CANCELLED", release_by_reconcile)])
async def test_release_writes_off_the_overrun_of_a_job_that_did_not_finish(pg, status, release):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 150, status=status)
    await release(pool, jid)
    assert await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", jid) == "RELEASED"
    # The usage it ran stays charged up to the 80 held and 20 free; the 50 past that is written off.
    assert await write_offs(pool, "user_id", user) == [50]
    assert await available(pool, user) == 0


@pytest.mark.asyncio
async def test_a_chat_job_lost_for_the_last_time_costs_nothing(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 150, status="RUNNING")
    await release_by_lost_heartbeat(pool, jid)
    assert await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", jid) == "RELEASED"
    assert await write_offs(pool, "user_id", user) == []
    assert await available(pool, user) == 100


@pytest.mark.asyncio
async def test_release_caps_a_company_overrun(pg):
    pool, new_user, new_company = pg
    user = await new_user()
    company = await new_company(user)
    await grant(pool, 100, company=company)
    jid = await job(pool, user, 80, 300, company=company, status="FAILED")
    await release_directly(pool, jid)
    assert await write_offs(pool, "company_id", company) == [200]
    assert await available(pool, user, company) == 0


@pytest.mark.asyncio
async def test_release_within_the_hold_writes_nothing_off(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 30, status="FAILED")
    await release_directly(pool, jid)
    assert await write_offs(pool, "user_id", user) == []
    assert await available(pool, user) == 70


@pytest.mark.asyncio
async def test_a_running_jobs_hold_is_not_counted_twice_in_the_shortfall(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 110, user=user)
    running = await job(pool, user, 80, 70)
    over = await job(pool, user, 20, 40)
    await settle(pool, over)
    # 110 credits less the 80 the running job may still use leave 30 for a 40 job: 10 is short, not 20.
    assert await write_offs(pool, "user_id", user) == [10]
    await use(pool, user, running, 10)
    assert await settle(pool, running) == 0
    assert await write_offs(pool, "user_id", user) == [10]
    assert await available(pool, user) == 0


@pytest.mark.asyncio
async def test_a_retried_job_is_written_off_again_under_a_new_reference(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 150, status="FAILED")
    await release_directly(pool, jid)
    await grant(pool, 80, user=user)
    async with pool.acquire() as conn:
        assert await AdminJobs(conn).retry(jid, NOW) is True
    await use(pool, user, jid, 100)
    await settle(pool, jid)
    assert await write_offs(pool, "user_id", user) == [50, 20]
    assert [r["reference_id"] for r in await pool.fetch(
        "SELECT reference_id FROM billing_ledger WHERE user_id = $1 AND type = 'WRITE_OFF' ORDER BY seq", user)] == [
        f"writeoff:{jid}", f"writeoff:{jid}:1"]
    assert await available(pool, user) == 0


@pytest.mark.asyncio
async def test_reconcile_skips_an_owner_whose_row_stays_locked(pg):
    pool, new_user, _ = pg
    busy, free = await new_user(), await new_user()
    for user in (busy, free):
        await grant(pool, 100, user=user)
    held = await job(pool, busy, 80, 30, status="DONE")
    done = await job(pool, free, 80, 30, status="DONE")
    async with pool.acquire() as webhook, webhook.transaction():
        await webhook.execute("SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE", busy)
        async with pool.acquire() as conn:
            # The lock timeout gives up on the busy owner instead of stalling the maintain pass behind the webhook.
            await asyncio.wait_for(PgJobs(conn).reconcile_credits(NOW), 10)
            with pytest.raises(Exception) as err:
                await asyncio.wait_for(settle_job(conn, held, NOW), 10)
            assert getattr(err.value, "sqlstate", None) == "55P03"
    assert await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", held) == "RESERVED"
    assert await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", done) == "SETTLED"
    async with pool.acquire() as conn:
        assert await PgJobs(conn).reconcile_credits(NOW) >= 1
    assert await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", held) == "SETTLED"


def usage(user, cost, status="SETTLED"):
    return AiUsage(id=uuid4(), user_id=user, provider="OPENAI", model="m", managed=True, input_tokens=1,
                   output_tokens=1, cost_micro_credits=cost, status=status, created_at=NOW)


async def cancel(pool, jid):
    async with pool.acquire() as conn:
        return await AdminJobs(conn).cancel(jid, NOW)


@pytest.mark.asyncio
async def test_usage_after_an_admin_cancel_is_refused(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 0)
    store = AiUsageStore(DB(pool))
    reserved = usage(user, 0, "RESERVED")
    await store.create_for_job(reserved, jid)
    assert await cancel(pool, jid) is True
    # The worker's call returns after the cancel: neither its settle nor a new meter row is charged.
    with pytest.raises(LostClaim):
        await store.settle(reserved.id, 1, 1, 150)
    with pytest.raises(LostClaim):
        await store.create_for_job(usage(user, 150), jid)
    assert await available(pool, user) == 100
    assert await write_offs(pool, "user_id", user) == []


@pytest.mark.asyncio
async def test_a_fit_judge_on_a_cancelled_job_releases_its_reservation(pg, monkeypatch):
    from langchain_core.messages import AIMessage

    from app.domain.services.ai import AIGate
    from app.framework.fit_judge import judge_fit

    pool, new_user, _ = pg
    monkeypatch.setenv("QUEUE_BACKEND", "redis")
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 0)
    gate = AIGate(DB(pool), "key", None)

    class Cancelled:
        def __init__(self, **kwargs):
            pass

        def bind_tools(self, tools, **kwargs):
            self.schema = tools[0]
            return self

        async def ainvoke(self, messages, config=None, **kwargs):
            # The job is closed while the call runs; the callback's settle is refused.
            assert await cancel(pool, jid) is True
            for callback in config["callbacks"]:
                await callback.on_llm_end(SimpleNamespace(
                    generations=[], llm_output={"token_usage": {"prompt_tokens": 900, "completion_tokens": 400}}),
                    run_id=uuid4())
            return AIMessage(content="", tool_calls=[{
                "name": self.schema.__name__, "id": "fit",
                "args": {"tech_stack": 5, "experience_link": 5, "career_level": 5, "keyword": 5, "domain": 5}}])

    await judge_fit([], ["Python"], "", "Python", "FREE", permit=PERMIT, cls=Cancelled, gate=gate, job_id=jid, user_id=user)
    # The fit judge never settles after the call, so the callback must not leave the row RESERVED.
    assert await pool.fetchval("SELECT status FROM ai_usage WHERE job_id = $1", jid) == "RELEASED"
    month = datetime.now(timezone.utc).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    assert await AiUsageStore(DB(pool)).sum_cost_since(user, month) == 0
    assert await available(pool, user) == 100


@pytest.mark.asyncio
async def test_usage_of_a_job_without_a_reservation_is_refused(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 0, 0, reservation=None)
    with pytest.raises(LostClaim):
        await AiUsageStore(DB(pool)).create_for_job(usage(user, 150), jid)
    assert await available(pool, user) == 100


@pytest.mark.asyncio
async def test_a_cancel_waits_for_a_usage_write_in_flight_and_caps_it(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 0)
    db = DB(pool)
    store = AiUsageStore(db)
    reserved = usage(user, 0, "RESERVED")
    await store.create_for_job(reserved, jid)
    closing = []

    async def settle_then_hold():
        await store.settle(reserved.id, 1, 1, 150)
        closing.append(asyncio.create_task(cancel(pool, jid)))
        await asyncio.sleep(0.5)
        # The release waits on the reservation this write holds instead of closing it without the 150.
        assert not closing[0].done()

    await db.do(settle_then_hold)
    assert await closing[0] is True
    assert await write_offs(pool, "user_id", user) == [50]
    assert await available(pool, user) == 0


async def deadlocks(pool):
    return await pool.fetchval("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")


@pytest.mark.asyncio
async def test_usage_racing_a_close_never_leaves_a_negative_balance(pg):
    pool, new_user, new_company = pg
    rng = random.Random(254)
    before = await deadlocks(pool)
    for round_ in range(30):
        user = await new_user()
        company = await new_company(user) if round_ % 3 == 0 else None
        credits = rng.randint(0, 200)
        await grant(pool, credits, user=None if company else user, company=company)
        jid = await job(pool, user, rng.randint(0, credits), 0, company=company)
        store = AiUsageStore(DB(pool))

        async def write(cost, delay):
            # Spread the writes before, during and after the close.
            await asyncio.sleep(delay)
            try:
                await store.create_for_job(usage(user, cost), jid)
            except LostClaim:
                pass

        async def finish():
            await pool.execute("UPDATE ai_jobs SET status = 'DONE' WHERE id = $1", jid)
            await settle(pool, jid)

        close = cancel(pool, jid) if round_ % 2 else finish()
        await asyncio.gather(close, *(write(rng.randint(1, 120), rng.random() * 0.03) for _ in range(rng.randint(1, 6))))
        used = await pool.fetchval(
            "SELECT COALESCE(SUM(cost_micro_credits), 0) FROM ai_usage WHERE job_id = $1 AND status = 'SETTLED'", jid)
        owner_col, owner = ("company_id", company) if company else ("user_id", user)
        # Usage past the credits is written off exactly, whichever way the writes and the close interleave.
        assert sum(await write_offs(pool, owner_col, owner)) == max(used - credits, 0), round_
        assert await available(pool, user, company) == max(credits - used, 0), round_
        assert await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", jid) != "RESERVED"
    assert await deadlocks(pool) == before


@pytest.mark.asyncio
async def test_a_busy_owner_costs_the_pass_one_lock_attempt_not_one_per_reservation(pg, monkeypatch):
    from app.queue import credits

    pool, new_user, _ = pg
    attempts = []
    real_lock_owner = credits.lock_owner

    async def counting(conn, user_id, company_id):
        attempts.append(user_id)
        await real_lock_owner(conn, user_id, company_id)

    monkeypatch.setattr(credits, "lock_owner", counting)
    monkeypatch.setattr(credits, "LOCK_TIMEOUT", "200ms")
    busy, free = await new_user(), await new_user()
    for user in (busy, free):
        await grant(pool, 500, user=user)
    held = [await job(pool, busy, 80, 30, status="DONE") for _ in range(3)]
    dying = [await job(pool, busy, 80, 30) for _ in range(3)]
    await pool.execute("UPDATE ai_jobs SET attempts = max_attempts - 1 WHERE id = ANY($1::uuid[])", dying)
    done = await job(pool, free, 80, 30, status="DONE")
    async with pool.acquire() as webhook, webhook.transaction():
        await webhook.execute("SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE", busy)
        async with pool.acquire() as conn:
            for step in (lambda: PgJobs(conn).reconcile_credits(NOW), lambda: PgJobs(conn).mark_retry(dying, NOW)):
                attempts.clear()
                await asyncio.wait_for(step(), 15)
                # One lock attempt on the busy owner; its other reservations wait for the next pass.
                assert attempts.count(busy) == 1
    assert await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", done) == "SETTLED"
    assert await pool.fetchval(
        "SELECT count(*) FROM credit_reservations WHERE job_id = ANY($1::uuid[]) AND status = 'RESERVED'",
        held + dying) == 6
    async with pool.acquire() as conn:
        await PgJobs(conn).reconcile_credits(NOW + timedelta(minutes=10))
    assert await pool.fetchval(
        "SELECT count(*) FROM credit_reservations WHERE job_id = ANY($1::uuid[]) AND status = 'RESERVED'",
        held + dying) == 0


@pytest.mark.asyncio
async def test_a_stale_fit_attempt_cannot_release_the_retried_reservation(pg, monkeypatch):
    """The old attempt's release waits on the row the retry is reserving, then must not clear it."""
    from app.domain import entities as ent
    from app.domain.services.ai import AIGate
    from app.framework.llm import AiUsageCallback

    monkeypatch.setenv("QUEUE_BACKEND", "redis")
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 0)
    gate = AIGate(DB(pool), "key", None)
    ai = ent.AiOptions(provider="OPENAI", model="deepseek/deepseek-v4.1-flash", effort="LOW")
    first = await gate._reserve(user, ai, "system", "user", jid, purpose="fit")
    assert first is not None and first.generation == 1

    started = asyncio.Event()
    holding = asyncio.Event()

    async def retry():
        async with pool.acquire() as conn, conn.transaction():
            second = await AIGate(DB(conn), "key", None)._reserve(
                user, ai, "system", "user", jid, purpose="fit")
            assert second is not None and second.generation == 2
            holding.set()
            await started.wait()
            return second

    async def stale_release():
        await holding.wait()
        started.set()
        await gate._release(first.id, first.generation)

    second, _ = await asyncio.gather(retry(), stale_release())
    row = await pool.fetchrow(
        "SELECT status, reservation_gen, cost_micro_credits FROM ai_usage WHERE id = $1",
        first.id,
    )
    assert row["status"] == "RESERVED"
    assert row["reservation_gen"] == 2
    assert row["cost_micro_credits"] > 0

    callback = AiUsageCallback(gate.usage, user, jid, first.id, first.generation, model=ai.model)
    await callback.on_llm_error(RuntimeError("stale attempt"), run_id=uuid4())
    still = await pool.fetchval("SELECT status FROM ai_usage WHERE id = $1", first.id)
    assert still == "RESERVED"

    await gate._settle(second.id, "m", 11, 7, second.generation)
    billed = await pool.fetchrow(
        "SELECT status, cost_micro_credits FROM ai_usage WHERE id = $1", first.id,
    )
    assert billed["status"] == "SETTLED"
    assert billed["cost_micro_credits"] > 0
    await gate._release(first.id, first.generation)
    left = await pool.fetchval(
        "SELECT cost_micro_credits FROM ai_usage WHERE id = $1", first.id,
    )
    assert left == billed["cost_micro_credits"]


@pytest.mark.asyncio
async def test_settle_with_a_stale_generation_keeps_the_newer_reservation(pg, monkeypatch):
    """A stale generation must not bill the reservation a retry just opened."""
    from app.domain import entities as ent
    from app.domain.services.ai import AIGate
    from app.framework.llm import AiUsageCallback

    monkeypatch.setenv("QUEUE_BACKEND", "redis")
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 0)
    gate = AIGate(DB(pool), "key", None)
    ai = ent.AiOptions(provider="OPENAI", model="deepseek/deepseek-v4.1-flash", effort="LOW")
    first = await gate._reserve(user, ai, "system", "user", jid, purpose="fit")
    second = await gate._reserve(user, ai, "system", "user", jid, purpose="fit")
    assert first is not None and second is not None
    assert first.id == second.id
    assert first.generation == 1 and second.generation == 2

    store = AiUsageStore(DB(pool))
    callback = AiUsageCallback(store, user, jid, first.id, first.generation, model=ai.model)
    await callback.on_llm_end(SimpleNamespace(
        generations=[], llm_output={"token_usage": {"prompt_tokens": 9, "completion_tokens": 8}}),
        run_id=uuid4())
    held = await pool.fetchrow(
        "SELECT status, reservation_gen, cost_micro_credits FROM ai_usage WHERE id = $1", first.id)
    assert held["status"] == "RESERVED"
    assert held["reservation_gen"] == 2
    assert held["cost_micro_credits"] > 0

    with pytest.raises(LostClaim):
        await store.settle(first.id, 9, 8, 150, first.generation)
    await store.settle(second.id, 3, 4, 220, second.generation)
    billed = await pool.fetchrow(
        "SELECT status, reservation_gen, input_tokens, output_tokens FROM ai_usage WHERE id = $1",
        first.id)
    assert billed["status"] == "SETTLED"
    assert billed["reservation_gen"] == 2
    assert billed["input_tokens"] == 3 and billed["output_tokens"] == 4


def empty_reply_error() -> dict:
    return {
        "code": "PROVIDER_ERROR",
        "message": "답을 만들지 못했어요. 잠시 뒤에 한 번 더 보내 주세요.",
        "details": {"cause": "EMPTY_REPLY", "retryable": True},
    }


@pytest.mark.asyncio
async def test_release_waives_a_blank_failed_turn(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())

    await release_directly(pool, jid)

    assert await write_offs(pool, "user_id", user) == [30]
    assert await available(pool, user) == 100
    # Closing again changes nothing.
    await release_directly(pool, jid)
    assert await write_offs(pool, "user_id", user) == [30]
    assert await available(pool, user) == 100


@pytest.mark.asyncio
async def test_settle_waives_a_silent_blank_background_run(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 30, status="DONE")
    other = await job(pool, user, 20, 10, status="DONE")
    await pool.execute(
        "UPDATE ai_jobs SET result = $2::jsonb WHERE id = $1", jid, json.dumps({"cause": "EMPTY_REPLY"}))

    await settle(pool, jid)
    await settle(pool, other)

    assert await write_offs(pool, "user_id", user) == [30]
    assert await available(pool, user) == 90


@pytest.mark.asyncio
async def test_a_retried_blank_job_writes_off_only_the_new_usage(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())
    await release_directly(pool, jid)

    async with pool.acquire() as conn:
        assert await AdminJobs(conn).retry(jid, NOW) is True
    await use(pool, user, jid, 50)
    await pool.execute(
        "UPDATE ai_jobs SET status = 'FAILED', error = $2::jsonb WHERE id = $1",
        jid, json.dumps(empty_reply_error()))
    await release_directly(pool, jid)

    assert await write_offs(pool, "user_id", user) == [30, 50]
    assert [r["reference_id"] for r in await pool.fetch(
        "SELECT reference_id FROM billing_ledger WHERE user_id = $1 "
        "AND type = 'WRITE_OFF' ORDER BY seq",
        user)] == [f"writeoff:{jid}", f"writeoff:{jid}:1"]
    assert await available(pool, user) == 100


@pytest.mark.asyncio
async def test_release_still_charges_a_failure_with_another_cause(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(
        pool, user, 80, 30, status="FAILED",
        error={"code": "PROVIDER_ERROR", "message": "x", "details": {"cause": "rate_limit"}})

    await release_directly(pool, jid)

    assert await write_offs(pool, "user_id", user) == []
    assert await available(pool, user) == 70


@pytest.mark.asyncio
async def test_release_waives_a_blank_failed_company_turn(pg):
    pool, new_user, new_company = pg
    user = await new_user()
    company = await new_company(user)
    await grant(pool, 100, company=company)
    jid = await job(
        pool, user, 80, 30, company=company, status="FAILED", error=empty_reply_error())

    await release_directly(pool, jid)

    assert await write_offs(pool, "company_id", company) == [30]
    assert await available(pool, user, company) == 100


@pytest.mark.asyncio
async def test_three_blank_turns_a_day_are_free_and_the_fourth_is_charged(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 1000, user=user)
    for _ in range(3):
        jid = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())
        await release_directly(pool, jid)
    assert await write_offs(pool, "user_id", user) == [30, 30, 30]
    assert await available(pool, user) == 1000

    fourth = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())
    await release_directly(pool, fourth)

    assert await write_offs(pool, "user_id", user) == [30, 30, 30]
    assert await available(pool, user) == 970


@pytest.mark.asyncio
async def test_blank_turns_from_yesterday_kst_do_not_use_todays_free_slots(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 1000, user=user)
    yesterday = NOW - timedelta(days=1)
    for _ in range(3):
        jid = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())
        async with pool.acquire() as conn:
            await release_job(conn, jid, yesterday)

    today = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())
    await release_directly(pool, today)

    assert await write_offs(pool, "user_id", user) == [30, 30, 30, 30]
    assert await available(pool, user) == 1000


@pytest.mark.asyncio
async def test_the_free_blank_day_starts_at_kst_midnight(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 1000, user=user)
    # 2026-11-09 01:00 KST: today in Korea, still 2026-11-08 in UTC.
    kst_today = datetime(2026, 11, 8, 16, 0, tzinfo=timezone.utc)
    for _ in range(3):
        jid = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())
        async with pool.acquire() as conn:
            await release_job(conn, jid, kst_today)

    fourth = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())
    await release_directly(pool, fourth)

    assert await write_offs(pool, "user_id", user) == [30, 30, 30]
    assert await available(pool, user) == 970


@pytest.mark.asyncio
async def test_another_users_blank_turns_do_not_use_the_free_slots(pg):
    pool, new_user, _ = pg
    user = await new_user()
    other = await new_user()
    await grant(pool, 1000, user=user)
    await grant(pool, 1000, user=other)
    for _ in range(3):
        jid = await job(pool, other, 80, 30, status="FAILED", error=empty_reply_error())
        await release_directly(pool, jid)

    mine = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())
    await release_directly(pool, mine)

    assert await write_offs(pool, "user_id", user) == [30]
    assert await available(pool, user) == 1000


@pytest.mark.asyncio
async def test_a_retried_blank_job_counts_once_toward_the_daily_free_limit(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 1000, user=user)
    first = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())
    await release_directly(pool, first)
    async with pool.acquire() as conn:
        assert await AdminJobs(conn).retry(first, NOW) is True
    await use(pool, user, first, 20)
    await pool.execute(
        "UPDATE ai_jobs SET status = 'FAILED', error = $2::jsonb WHERE id = $1",
        first, json.dumps(empty_reply_error()))
    await release_directly(pool, first)
    for _ in range(2):
        jid = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())
        await release_directly(pool, jid)

    fourth = await job(pool, user, 80, 30, status="FAILED", error=empty_reply_error())
    await release_directly(pool, fourth)

    assert await write_offs(pool, "user_id", user) == [30, 20, 30, 30]
    assert await available(pool, user) == 970


async def raised(pool, jid, total, usage_id=None):
    async with pool.acquire() as conn, conn.transaction():
        return await raise_hold(conn, jid, usage_id or uuid4(), total, NOW)


async def held(pool, jid):
    return int(await pool.fetchval("SELECT amount_micro FROM credit_reservations WHERE job_id = $1", jid))


@pytest.mark.asyncio
async def test_a_hold_grows_while_the_balance_covers_it_and_never_shrinks(pg):
    pool, user, _ = pg
    uid = await user()
    await grant(pool, 1000, user=uid)
    jid = await job(pool, uid, 100, 0)

    assert await raised(pool, jid, 1000) is None and await held(pool, jid) == 1000
    assert await raised(pool, jid, 300) is None and await held(pool, jid) == 1000
    assert await raised(pool, jid, 1001) == "BALANCE" and await held(pool, jid) == 1000


@pytest.mark.asyncio
async def test_a_hold_that_only_other_running_turns_block_says_so(pg):
    pool, user, _ = pg
    uid = await user()
    await grant(pool, 1000, user=uid)
    jid = await job(pool, uid, 100, 0)
    await job(pool, uid, 800, 0)

    assert await raised(pool, jid, 500) == "RUNNING_TURNS"
    assert await raised(pool, jid, 1100) == "BALANCE"
    assert await held(pool, jid) == 100


@pytest.mark.asyncio
async def test_two_parallel_raises_never_both_take_the_last_credits(pg):
    pool, user, _ = pg
    uid = await user()
    await grant(pool, 1000, user=uid)
    jobs = [await job(pool, uid, 100, 0) for _ in range(2)]

    answers = await asyncio.gather(*(raised(pool, jid, 700) for jid in jobs))

    assert sorted(answers, key=str) == [None, "RUNNING_TURNS"]
    assert sorted([await held(pool, jid) for jid in jobs]) == [100, 700]


@pytest.mark.asyncio
async def test_usage_already_written_is_not_taken_twice_from_the_balance(pg):
    pool, user, _ = pg
    uid = await user()
    await grant(pool, 1000, user=uid)
    jid = await job(pool, uid, 100, 400)

    assert await raised(pool, jid, 601) == "BALANCE"
    assert await raised(pool, jid, 600) is None
    assert await held(pool, jid) == 1000


@pytest.mark.asyncio
async def test_the_turns_own_usage_row_is_not_added_to_its_total(pg):
    pool, user, _ = pg
    uid = await user()
    await grant(pool, 1000, user=uid)
    jid = await job(pool, uid, 100, 300)
    own = await pool.fetchval("SELECT id FROM ai_usage WHERE job_id = $1", jid)

    assert await raised(pool, jid, 1001, own) == "BALANCE"
    assert await raised(pool, jid, 1000, own) is None
    assert await held(pool, jid) == 1000


@pytest.mark.asyncio
async def test_a_company_hold_grows_from_the_company_balance(pg):
    pool, user, company = pg
    uid = await user()
    cid = await company(uid)
    await grant(pool, 500, company=cid)
    jid = await job(pool, uid, 100, 0, company=cid)

    assert await raised(pool, jid, 500) is None
    assert await raised(pool, jid, 501) == "BALANCE"


def late(user, cost, request="r1"):
    return usage(user, cost).model_copy(update={"id": uuid5(NAMESPACE_URL, request)})


async def charge(pool, row, jid):
    async with pool.acquire() as conn, conn.transaction():
        await charge_late(conn, AiUsageStore(SimpleNamespace(q=lambda: conn)), row, jid)


async def test_a_cut_request_is_charged_once_after_its_job_closed(pg):
    pool, user, _ = pg
    u = await user()
    await grant(pool, 1000, user=u)
    jid = await job(pool, u, 500, 100, status="CANCELLED")
    await release_directly(pool, jid)
    row = late(u, 40, str(u))
    await charge(pool, row, jid)
    await charge(pool, row, jid)
    assert await available(pool, u) == 860


async def test_a_cut_request_never_takes_the_balance_below_zero(pg):
    pool, user, company = pg
    u = await user()
    await grant(pool, 30, user=u)
    jid = await job(pool, u, 30, 0, status="CANCELLED", reservation="RELEASED")
    await charge(pool, late(u, 40, str(u)), jid)
    assert await available(pool, u) == 0
    member = await user()
    c = await company(member)
    await grant(pool, 25, company=c)
    jid = await job(pool, member, 25, 0, company=c, status="CANCELLED", reservation="RELEASED")
    await charge(pool, late(member, 40, str(member)), jid)
    assert await available(pool, None, c) == 0


async def test_a_cut_request_of_a_blank_answer_stays_free(pg):
    pool, user, _ = pg
    u = await user()
    await grant(pool, 1000, user=u)
    jid = await job(pool, u, 500, 0, status="FAILED", reservation="RELEASED", error=empty_reply_error())
    await charge(pool, late(u, 40, str(u)), jid)
    assert await available(pool, u) == 1000


async def queued_behind_owner(pool, user, *calls):
    """Start each call while another connection holds the user's row: each passes its first read, then waits for the
    row in this order."""
    async def waiting(count):
        sql = "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
        while await pool.fetchval(sql) < count:
            await asyncio.sleep(0.02)

    tasks = []
    async with pool.acquire() as holder, holder.transaction():
        await holder.execute("SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE", user)
        for count, call in enumerate(calls, 1):
            tasks.append(asyncio.create_task(call))
            await asyncio.wait_for(waiting(count), 2)
    return await asyncio.gather(*tasks)


@pytest.mark.asyncio
async def test_two_closes_of_one_job_at_once_settle_and_write_off_once(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 150)

    assert await queued_behind_owner(pool, user, settle(pool, jid), settle(pool, jid)) == [0, 0]

    assert await write_offs(pool, "user_id", user) == [50]
    assert await available(pool, user) == 0


@pytest.mark.asyncio
async def test_a_raise_that_waited_does_not_shrink_the_hold_another_call_grew(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 1000, user=user)
    jid = await job(pool, user, 100, 0)

    assert await queued_behind_owner(pool, user, raised(pool, jid, 800), raised(pool, jid, 600)) == [None, None]

    assert await held(pool, jid) == 800


@pytest.mark.asyncio
async def test_a_close_that_fails_for_another_reason_than_a_busy_row_is_not_hidden(pg):
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, 100, user=user)
    jid = await job(pool, user, 80, 30, status="DONE")
    row = {"job_id": jid, "user_id": user, "company_id": None, "status": "DONE"}

    async with pool.acquire() as holder, holder.transaction():
        await holder.execute("SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE", user)
        async with pool.acquire() as conn:
            # The statement is cancelled (57014) before the lock timeout (55P03) can fire.
            await conn.execute("SET statement_timeout = 300")
            with pytest.raises(Exception) as err:
                await close_each(conn, [row], NOW)
    assert getattr(err.value, "sqlstate", None) == "57014"
    assert await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", jid) == "RESERVED"


@pytest.mark.asyncio
async def test_a_hold_grows_past_neither_the_runs_of_the_person_nor_on_a_job_that_is_not_a_chat(pg):
    pool, user, _ = pg
    uid = await user()
    await grant(pool, 1000, user=uid)
    jid = await job(pool, uid, 100, 0)
    session = uuid4()
    await pool.execute(
        "INSERT INTO code.code_sessions (id, owner_user_id, title, status, created_at, updated_at) "
        "VALUES ($1, $2, 'Code', 'completed', now(), now())", session, uid)
    await pool.execute(
        "INSERT INTO code_run_credits (run_id, session_id, user_id, model, amount_micro, status, created_at, "
        "updated_at) VALUES ($1, $2, $3, 'm', 600, 'RESERVED', now(), now())", uuid4(), session, uid)
    assert await raised(pool, jid, 500) == "RUNNING_TURNS" and await held(pool, jid) == 100
    await pool.execute("UPDATE ai_jobs SET type = 'gap' WHERE id = $1", jid)
    assert await raised(pool, jid, 300) is None and await held(pool, jid) == 100
    await pool.execute("DELETE FROM code.code_sessions WHERE id = $1", session)


@pytest.mark.asyncio
async def test_a_short_hold_takes_all_that_is_left_only_from_the_least_it_needs(pg):
    pool, user, _ = pg
    uid = await user()
    await grant(pool, 1000, user=uid)
    jid = await job(pool, uid, 100, 0)

    async def raise_to(total, least):
        async with pool.acquire() as conn, conn.transaction():
            return await raise_hold(conn, jid, uuid4(), total, NOW, least=least)

    assert await raise_to(2000, 1500) == "BALANCE" and await held(pool, jid) == 100
    assert await raise_to(2000, 500) is None and await held(pool, jid) == 1000


@pytest.mark.asyncio
async def test_a_company_balance_counts_settled_usage_of_members_once_and_only_company_rows(pg):
    pool, user, company = pg
    member = await user()
    cid = await company(member)
    await grant(pool, 1000, company=cid)
    await job(pool, member, 300, 100, company=cid)
    await pool.execute(
        "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, "
        "cost_micro_credits, status) VALUES ($1, $2, 'OPENAI', 'm', true, 1, 1, 50, 'PENDING')", uuid4(), member)
    assert await available(pool, member, cid) == 600
    async with pool.acquire() as conn:
        # The 100 the running job used are inside its hold of 300: counted once.
        assert await available_micro(conn, member, cid, unused_holds=True) == 700
    other = await user()
    await grant(pool, 100, user=other)
    await pool.execute(
        "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, "
        "cost_micro_credits, status) VALUES ($1, $2, 'OPENAI', 'm', true, 1, 1, 50, 'PENDING')", uuid4(), other)
    assert await available(pool, other) == 100


@pytest.mark.asyncio
async def test_a_late_cost_of_a_person_already_below_zero_charges_and_pays_nothing(pg):
    pool, user, _ = pg
    u = await user()
    await grant(pool, 30, user=u)
    await job(pool, u, 0, 50, reservation=None, status="DONE")
    jid = await job(pool, u, 30, 0, status="CANCELLED", reservation="RELEASED")
    await charge(pool, late(u, 40, str(u)), jid)
    assert await available(pool, u) == -20
