"""Whose money a credit read or write touches: several people and companies hold rows of the same kind, and what one
does never counts, charges or writes off another's. Real Postgres (BILLING_PG_URL)."""

from __future__ import annotations

from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

from app.infrastructure.store_ai import AiUsageStore
from app.queue.credits import available_micro, charge_late
from app.queue.job_ends import JobEnds
from app.queue.pg_jobs import PgJobs
from tests.credit_helpers import NOW, available, grant, job, settle, write_offs
from tests.test_credits_settle_pg import (
    charge,
    empty_reply_error,
    held,
    late,
    raised,
    release_directly,
)


async def usage_row(pool, user, jid, cost, status="SETTLED", source="turn"):
    uid = uuid4()
    await pool.execute(
        "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, "
        "cost_micro_credits, status, job_id, source) VALUES ($1, $2, 'OPENAI', 'm', true, 1, 1, $3, $4, $5, $6)",
        uid, user, cost, status, jid, source)
    return uid


async def run_hold(pool, table, user, amount, status="RESERVED"):
    """A project or Code run's own hold."""
    run = uuid4()
    if table == "project_run_credits":
        plan = uuid4()
        await pool.execute("INSERT INTO project_blueprints (id, user_id, title) VALUES ($1, $2, 'p')", plan, user)
        await pool.execute(
            "INSERT INTO cli_runs (id, user_id, project_id, provider, runner, state, prompt, payload_hash) "
            "VALUES ($1, $2, $3, 'PUSH', 'GITHUB_ACTIONS', 'VERIFIED', 'p', 'h')", run, user, plan)
    extra = (", model", ", 'm'") if table == "code_run_credits" else ("", "")
    await pool.execute(
        f"INSERT INTO {table} (run_id, user_id, amount_micro, status, created_at, updated_at{extra[0]}) "
        f"VALUES ($1, $2, $3, $4, now(), now(){extra[1]})", run, user, amount, status)


async def test_a_balance_counts_only_its_owners_rows(credit_db):
    pool, user, company = credit_db
    mine, theirs = await user(), await user()
    await grant(pool, 100, user=mine)
    await grant(pool, 5000, user=theirs)
    await job(pool, theirs, 700, 300)
    firm, other = await company(mine), await company(theirs)
    await grant(pool, 1000, company=firm)
    await grant(pool, 1000, company=other)
    await job(pool, theirs, 900, 0, company=other)

    assert await available(pool, mine) == 100
    assert await available(pool, mine, firm) == 1000


async def test_only_settled_usage_lowers_what_a_running_hold_still_owes(credit_db):
    pool, user, _ = credit_db
    mine = await user()
    await grant(pool, 100, user=mine)
    jid = await job(pool, mine, 80, 0)
    await usage_row(pool, mine, jid, 50, status="RESERVED")

    async with pool.acquire() as conn:
        assert await available_micro(conn, mine, None, unused_holds=True) == 20


async def test_a_settle_books_settled_usage_only(credit_db):
    pool, user, _ = credit_db
    mine = await user()
    await grant(pool, 1000, user=mine)
    jid = await job(pool, mine, 80, 30)
    await usage_row(pool, mine, jid, 40, status="RESERVED")

    assert await settle(pool, jid) == 50
    assert await pool.fetchval("SELECT settled_micro FROM credit_reservations WHERE job_id = $1", jid) == 30


async def test_a_hold_counts_no_unsettled_usage_as_already_paid(credit_db):
    pool, user, _ = credit_db
    mine = await user()
    await grant(pool, 100, user=mine)
    jid = await job(pool, mine, 100, 0)
    await usage_row(pool, mine, jid, 300, status="RESERVED")

    assert await raised(pool, jid, 300) == "BALANCE"
    assert await held(pool, jid) == 100


async def test_a_closed_hold_is_not_grown(credit_db):
    pool, user, _ = credit_db
    mine = await user()
    await grant(pool, 100, user=mine)
    jid = await job(pool, mine, 50, 0, reservation="RELEASED")

    assert await raised(pool, jid, 500) is None
    assert await held(pool, jid) == 50


async def test_the_reason_a_hold_cannot_grow_looks_at_the_owners_open_work_only(credit_db):
    pool, user, company = credit_db
    mine, theirs = await user(), await user()
    await grant(pool, 100, user=mine)
    await grant(pool, 5000, user=theirs)
    jid = await job(pool, mine, 100, 0)
    await job(pool, mine, 800, 0, status="DONE", reservation="RELEASED")
    await job(pool, theirs, 800, 0)
    await run_hold(pool, "project_run_credits", mine, 800, status="RELEASED")
    await run_hold(pool, "code_run_credits", mine, 800, status="RELEASED")
    await run_hold(pool, "project_run_credits", theirs, 800)
    await run_hold(pool, "code_run_credits", theirs, 800)

    assert await raised(pool, jid, 500) == "BALANCE"

    firm, other = await company(mine), await company(theirs)
    await grant(pool, 100, company=firm)
    await grant(pool, 5000, company=other)
    shared = await job(pool, mine, 100, 0, company=firm)
    await job(pool, theirs, 800, 0, company=other)

    assert await raised(pool, shared, 500) == "BALANCE"


async def test_each_blank_job_of_a_company_is_written_off_in_full(credit_db):
    pool, user, company = credit_db
    mine = await user()
    firm = await company(mine)
    await grant(pool, 1000, company=firm)
    for _ in range(2):
        jid = await job(pool, mine, 80, 30, company=firm, status="FAILED", error=empty_reply_error())
        await release_directly(pool, jid)

    assert await write_offs(pool, "company_id", firm) == [30, 30]


async def test_the_daily_free_blank_turns_are_per_person_and_per_company(credit_db):
    pool, user, company = credit_db
    mine, colleague = await user(), await user()
    firm = await company(mine)
    elsewhere = await company(await user())
    await grant(pool, 1000, company=firm)
    await grant(pool, 1000, company=elsewhere)

    async def blank(person, of):
        jid = await job(pool, person, 80, 30, company=of, status="FAILED", error=empty_reply_error())
        await release_directly(pool, jid)

    for _ in range(3):
        await blank(colleague, firm)
    for _ in range(3):
        await blank(mine, firm)
    await blank(mine, elsewhere)

    assert len(await write_offs(pool, "company_id", firm)) == 6
    assert await write_offs(pool, "company_id", elsewhere) == [30]


async def test_a_late_charge_takes_nothing_for_a_lost_or_running_try(credit_db):
    pool, user, _ = credit_db
    mine = await user()
    await grant(pool, 1000, user=mine)
    waiting = await job(pool, mine, 100, 0, status="RETRY")
    moved_on = await job(pool, mine, 100, 0, status="CANCELLED", reservation="RELEASED")
    running = await job(pool, mine, 100, 0)
    turns = {jid: await usage_row(pool, mine, jid, 0) for jid in (waiting, moved_on, running)}
    await pool.execute("UPDATE ai_usage SET reservation_gen = 2 WHERE id = $1", turns[moved_on])

    answers = []
    for name, jid in (("waiting", waiting), ("moved", moved_on), ("running", running)):
        async with pool.acquire() as conn, conn.transaction():
            answers.append(await charge_late(
                conn, AiUsageStore(SimpleNamespace(q=lambda: conn)), late(mine, 40, name + str(jid)), jid,
                turns[jid], 1))

    assert answers == [None, None, True]
    assert await pool.fetchval("SELECT COALESCE(SUM(cost_micro_credits), 0) FROM ai_usage WHERE user_id = $1", mine) == 0
    await charge(pool, late(mine, 40, "no-turn" + str(mine)), moved_on)
    assert await available(pool, mine) == 760


async def test_a_lost_try_empties_the_chat_jobs_own_usage_only(credit_db):
    pool, user, _ = credit_db
    mine = await user()
    await grant(pool, 1000, user=mine)
    chat = await job(pool, mine, 100, 0)
    other = await job(pool, mine, 100, 0)
    await pool.execute("UPDATE ai_jobs SET type = 'doc' WHERE id = $1", other)
    spent = await usage_row(pool, mine, chat, 10)
    browser = await usage_row(pool, mine, chat, 20, source="browser")
    document = await usage_row(pool, mine, other, 30)

    async with pool.acquire() as conn:
        await PgJobs(conn).mark_retry([chat, other], NOW)

    costs = {r["id"]: int(r["cost_micro_credits"]) for r in await pool.fetch(
        "SELECT id, cost_micro_credits FROM ai_usage WHERE user_id = $1", mine)}
    assert costs == {spent: 0, browser: 20, document: 30}


async def test_a_job_that_beat_again_is_not_taken_back(credit_db):
    pool, user, _ = credit_db
    mine = await user()
    jid = await job(pool, mine, 100, 0)
    await pool.execute("UPDATE ai_jobs SET heartbeat_at = $2 WHERE id = $1", jid, NOW)

    async with pool.acquire() as conn:
        rows = await PgJobs(conn).mark_retry([jid], NOW, {jid: NOW - timedelta(minutes=5)})

    assert rows == []
    assert await pool.fetchval("SELECT status FROM ai_jobs WHERE id = $1", jid) == "RUNNING"


async def test_reconcile_leaves_running_and_just_ended_jobs_held(credit_db):
    pool, user, _ = credit_db
    mine = await user()
    await grant(pool, 1000, user=mine)
    running = await job(pool, mine, 100, 0)
    just_ended = await job(pool, mine, 100, 0, status="DONE")
    await pool.execute("UPDATE ai_jobs SET updated_at = $2 WHERE id = $1", just_ended, NOW)

    async with pool.acquire() as conn:
        await PgJobs(conn).reconcile_credits(NOW)

    states = [await pool.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", j)
              for j in (running, just_ended)]
    assert states == ["RESERVED", "RESERVED"]


async def test_a_job_that_will_retry_keeps_its_hold():
    released: list = []

    class Stub:
        async def fail(self, *_):
            return {"status": "RETRY"}

        async def delay(self, *_):
            return None

        ack = dead = delay

    async def release(_db, job_id):
        released.append(job_id)

    ends = JobEnds(Stub(), Stub(), "g", release, release, None, lambda: NOW)
    await ends.retry({"id": uuid4(), "queue": "q:chat"}, SimpleNamespace(queue="q:chat", id="1"), RuntimeError(), 1)

    assert released == []


async def test_a_persons_hold_grows_past_closed_and_other_peoples_run_holds(credit_db):
    pool, user, _ = credit_db
    mine, theirs = await user(), await user()
    await grant(pool, 1000, user=mine)
    jid = await job(pool, mine, 100, 0)
    for table in ("project_run_credits", "code_run_credits"):
        await run_hold(pool, table, mine, 800, status="RELEASED")
        await run_hold(pool, table, theirs, 800)

    assert await raised(pool, jid, 900) is None


async def test_a_dead_job_gives_its_hold_back():
    released: list = []

    class Stub:
        async def fail(self, *_):
            return {"status": "DEAD"}

        async def ack(self, *_):
            return None

        dead = delay = emit = ack

    async def release(_db, job_id):
        released.append(job_id)

    ends = JobEnds(Stub(), Stub(), "g", release, release, None, lambda: NOW)
    job_id = uuid4()

    await ends.retry({"id": job_id, "queue": "q:chat"}, SimpleNamespace(queue="q:chat", id="1"), RuntimeError(), 1)

    assert released == [job_id]
