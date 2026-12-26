"""Whether a stored approval card still has to be sent, on a migrated Postgres (BILLING_PG_URL)."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.harness.approval import card_unsent

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


async def test_a_pending_card_without_an_event_is_unsent_until_it_has_one():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    user, job, card = uuid4(), uuid4(), uuid4()
    db = DB(pool)
    try:
        await pool.execute(
            "INSERT INTO users (id, provider, provider_subject, display_name) "
            "VALUES ($1, 'test', $2, 'card')", user, str(user))
        await pool.execute(
            "INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload) "
            "VALUES ($1, 'chat', 'q:chat', $2, 'RUNNING', 3, '{}')", job, user)
        await pool.execute(
            "INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, job_id) "
            "VALUES ($1, $2, 'TOOL_ACTION', $1, 'h', 'PENDING', $3)", card, user, job)
        assert await card_unsent(db, str(card))

        await pool.execute("UPDATE approvals SET status = 'REJECTED' WHERE id = $1", card)
        assert not await card_unsent(db, str(card))

        await pool.execute("UPDATE approvals SET status = 'PENDING' WHERE id = $1", card)
        await pool.execute(
            "INSERT INTO chat_events (job_id, type, payload) VALUES ($1, 'approval', $2)",
            job, {"id": str(card)})
        assert not await card_unsent(db, str(card))
    finally:
        await pool.execute("DELETE FROM approvals WHERE id = $1", card)
        await pool.execute("DELETE FROM ai_jobs WHERE id = $1", job)
        await pool.execute("DELETE FROM users WHERE id = $1", user)
        await pool.close()
