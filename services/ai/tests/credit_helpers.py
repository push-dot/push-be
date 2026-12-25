"""Rows and reads of the credit tests on a migrated Postgres."""

import json
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from app.queue.credits import available_micro, settle_job

NOW = datetime(2026, 11, 9, 12, 0, tzinfo=timezone.utc)


async def grant(pool, amount, user=None, company=None):
    await pool.execute(
        "INSERT INTO billing_ledger "
        "(id, user_id, company_id, type, amount_micro_credits, balance_after, reference_id) "
        "SELECT $1, $2, $3, 'PURCHASE', $4, COALESCE((SELECT balance_after FROM billing_ledger "
        "WHERE user_id = $2 ORDER BY seq DESC LIMIT 1), 0) + $4, $5",
        uuid4(), user, company, amount, "grant:" + str(uuid4()))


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
            "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, "
            "output_tokens, cost_micro_credits, status, job_id) "
            "VALUES ($1, $2, 'OPENAI', 'm', true, 1, 1, $3, 'SETTLED', $4)",
            uuid4(), user, used, jid)
    return jid


async def write_offs(pool, owner_col, owner):
    return [int(r["amount_micro_credits"]) for r in await pool.fetch(
        f"SELECT amount_micro_credits FROM billing_ledger WHERE {owner_col} = $1 "
        "AND type = 'WRITE_OFF' ORDER BY seq",
        owner)]


async def settle(pool, jid):
    async with pool.acquire() as conn:
        return await settle_job(conn, jid, NOW)


async def available(pool, user, company=None):
    async with pool.acquire() as conn:
        return await available_micro(conn, user, company)
