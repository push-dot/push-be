"""O-78/O-80/O-85/O-91 on a migrated Postgres (BILLING_PG_URL)."""

from __future__ import annotations

import os
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from app.harness.personal.tasks import list_tasks, upsert_task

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


async def person(db):
    user = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'test', $2, 'tasks')",
        user,
        str(user),
    )
    return user


async def bot_for(db, user):
    bot = uuid4()
    await db.q().execute(
        "INSERT INTO bots (id, user_id, kind, company_name, display_name) "
        "VALUES ($1, $2, 'company', 'ACME', 'ACME Bot')",
        bot,
        user,
    )
    return bot


async def conversation(db, user):
    conv = uuid4()
    await db.q().execute("INSERT INTO conversations (id, user_id) VALUES ($1, $2)", conv, user)
    return conv


async def test_create_list_and_append_only_history(db):
    user = await person(db)
    bot = await bot_for(db, user)
    made = await upsert_task(db, user, bot, title="서류 보내기", now=NOW)
    task = made["task"]
    assert task["status"] == "open"
    assert task["revision"] == 1
    assert task["waiting_since"] is None
    assert [row["title"] for row in await list_tasks(db, user, bot)] == ["서류 보내기"]
    events = await db.q().fetch(
        "SELECT from_status, to_status, revision FROM bot_task_events WHERE task_id = $1",
        task["id"],
    )
    got = [(e["from_status"], e["to_status"], e["revision"]) for e in events]
    assert got == [(None, "open", 1)]
    with pytest.raises(Exception, match="append-only"):
        await db.q().execute(
            "UPDATE bot_task_events SET actor = 'x' WHERE task_id = $1", task["id"]
        )


async def test_update_uses_revision_and_conflict_returns_current(db):
    user = await person(db)
    made = await upsert_task(db, user, None, title="첫 제목", now=NOW)
    task_id = made["task"]["id"]
    updated = await upsert_task(
        db,
        user,
        None,
        task_id=task_id,
        title="새 제목",
        expected_revision=1,
        now=NOW + timedelta(minutes=1),
    )
    assert updated["task"]["revision"] == 2
    assert updated["task"]["title"] == "새 제목"
    conflict = await upsert_task(
        db,
        user,
        None,
        task_id=task_id,
        title="또 수정",
        expected_revision=1,
        now=NOW + timedelta(minutes=2),
    )
    assert conflict["error"] == "REVISION_CONFLICT"
    assert conflict["status"] == 409
    assert conflict["current"]["revision"] == 2
    assert conflict["current"]["title"] == "새 제목"


async def test_waiting_sets_and_clears_waiting_since(db):
    user = await person(db)
    made = await upsert_task(db, user, None, title="기다리기", status="waiting", now=NOW)
    assert made["task"]["waiting_since"] == "2026-10-22T12:00:00Z"
    again = await upsert_task(
        db,
        user,
        None,
        task_id=made["task"]["id"],
        status="open",
        expected_revision=1,
        now=NOW + timedelta(hours=1),
    )
    assert again["task"]["waiting_since"] is None


async def test_done_is_blocked_by_pending_approval_then_succeeds(db):
    user = await person(db)
    conv = await conversation(db, user)
    made = await upsert_task(
        db, user, None, title="승인 기다리는 일", conversation_id=conv, now=NOW
    )
    task_id = made["task"]["id"]
    approval = uuid4()
    await db.q().execute(
        "INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, "
        "conversation_id) VALUES ($1, $2, 'TOOL_ACTION', $3, 'hash', 'PENDING', $4)",
        approval,
        user,
        task_id,
        conv,
    )
    blocked = await upsert_task(
        db,
        user,
        None,
        task_id=task_id,
        status="done",
        expected_revision=1,
        now=NOW + timedelta(hours=1),
    )
    assert blocked["error"] == "TASK_BLOCKED"
    assert blocked["status"] == 409
    assert blocked["blockers"]["pending_approvals"] == 1
    await db.q().execute("UPDATE approvals SET status = 'APPROVED' WHERE id = $1", approval)
    closed = await upsert_task(
        db,
        user,
        None,
        task_id=task_id,
        status="done",
        expected_revision=1,
        now=NOW + timedelta(hours=2),
    )
    assert closed["task"]["status"] == "done"
    assert closed["task"]["revision"] == 2


async def test_done_is_blocked_by_running_job_and_future_event(db):
    user = await person(db)
    conv = await conversation(db, user)
    event_id = uuid4()
    await db.q().execute(
        "INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at) "
        "VALUES ($1, $2, 'INTERVIEW', '면접', $3, $4)",
        event_id,
        user,
        NOW + timedelta(days=1),
        NOW + timedelta(days=1, hours=1),
    )
    job_id = uuid4()
    await db.q().execute(
        "INSERT INTO ai_jobs (id, type, queue, user_id, status, attempts, max_attempts, "
        "payload, conversation_id) VALUES ($1, 'chat', 'q:chat', $2, 'RUNNING', 0, 4, '{}', $3)",
        job_id,
        user,
        conv,
    )
    made = await upsert_task(
        db,
        user,
        None,
        title="닫기 보호",
        conversation_id=conv,
        source_job_id=job_id,
        calendar_event_id=event_id,
        now=NOW,
    )
    blocked = await upsert_task(
        db,
        user,
        None,
        task_id=made["task"]["id"],
        status="canceled",
        expected_revision=1,
        now=NOW + timedelta(hours=1),
    )
    assert blocked["error"] == "TASK_BLOCKED"
    assert blocked["blockers"] == {
        "pending_approvals": 0,
        "active_jobs": 1,
        "future_events": 1,
    }
    await db.q().execute("UPDATE ai_jobs SET status = 'DONE' WHERE id = $1", job_id)
    await db.q().execute("UPDATE calendar_events SET starts_at = $2 WHERE id = $1", event_id, NOW)
    closed = await upsert_task(
        db,
        user,
        None,
        task_id=made["task"]["id"],
        status="canceled",
        expected_revision=1,
        now=NOW + timedelta(hours=2),
    )
    assert closed["task"]["status"] == "canceled"
