"""O-107: a background document/ingest completion writes one result card and one push."""

from __future__ import annotations

import os
from datetime import UTC, datetime
from uuid import NAMESPACE_URL, uuid4, uuid5

import pytest

from app.infrastructure.store_chat_jobs import ChatJobStore, QueueJobs

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")

NOW = datetime(2026, 10, 22, 12, 0, tzinfo=UTC)


class _ConnPool:
    def __init__(self, conn):
        self.conn = conn

    def acquire(self):
        conn = self.conn

        class _Ctx:
            async def __aenter__(self):
                return conn

            async def __aexit__(self, *exc):
                return False

        return _Ctx()

    async def fetch(self, *args):
        return await self.conn.fetch(*args)

    async def fetchrow(self, *args):
        return await self.conn.fetchrow(*args)

    async def fetchval(self, *args):
        return await self.conn.fetchval(*args)

    async def execute(self, *args):
        return await self.conn.execute(*args)


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    conn = await asyncpg.connect(URL)
    await _init_conn(conn)
    tx = conn.transaction()
    await tx.start()
    try:
        yield DB(_ConnPool(conn))
    finally:
        await tx.rollback()
        await conn.close()


async def make_job(db, job_type="document"):
    user = uuid4()
    job_id = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'test', $2, 'doc')",
        user,
        str(user),
    )
    await db.q().execute(
        "INSERT INTO ai_jobs (id, type, queue, user_id, status, attempts, max_attempts, payload) "
        "VALUES ($1, $2, 'q:document', $3, 'RUNNING', 0, 4, '{}')",
        job_id,
        job_type,
        user,
    )
    return {
        "id": job_id,
        "type": job_type,
        "user_id": user,
        "company_id": None,
        "conversation_id": None,
        "payload": {},
    }


def notification_id(job_id):
    return uuid5(NAMESPACE_URL, f"doc-done-notification:{job_id}")


async def counts(db, job_id):
    cards = await db.q().fetchval(
        "SELECT count(*)::int FROM chat_events WHERE job_id = $1 AND type = 'result'", job_id
    )
    notes = await db.q().fetchval(
        "SELECT count(*)::int FROM notifications WHERE id = $1", notification_id(job_id)
    )
    jobs = await db.q().fetchval(
        "SELECT count(*)::int FROM ai_jobs WHERE idempotency_key = $1",
        f"doc-done:{job_id}",
    )
    return cards, notes, jobs


async def test_document_finish_writes_card_and_one_notify_job(db):
    job = await make_job(db)
    result = {"documentId": str(uuid4()), "title": "이력서"}
    await QueueJobs(ChatJobStore(db)).finish_background(job, result, NOW)
    assert await counts(db, job["id"]) == (1, 1, 0)
    card = await db.q().fetchrow(
        "SELECT payload FROM chat_events WHERE job_id = $1 AND type = 'result'", job["id"]
    )
    assert card["payload"]["documentId"] == result["documentId"]
    assert card["payload"]["a2ui"]["v0.9.1"]["messages"]
    note = await db.q().fetchrow(
        "SELECT type, title, body, target, pushed_at FROM notifications WHERE id = $1",
        notification_id(job["id"]),
    )
    assert note["type"] == "AI_DONE"
    assert note["title"] == "서류가 준비됐어요"
    assert note["target"] == {"kind": "document", "id": result["documentId"]}
    assert note["pushed_at"] is None
    status = await db.q().fetchval("SELECT status FROM ai_jobs WHERE id = $1", job["id"])
    assert status == "DONE"


async def test_repeating_the_completion_does_not_duplicate(db):
    job = await make_job(db, "ingest")
    result = {"nodes": 3}
    queue = QueueJobs(ChatJobStore(db))
    await queue.finish_background(job, result, NOW)
    await queue.finish_background(job, result, NOW)
    assert await counts(db, job["id"]) == (1, 1, 0)
