"""O-107: a background document/ingest completion writes one result card and one push."""

from __future__ import annotations

import os
from datetime import UTC, datetime
from uuid import NAMESPACE_URL, uuid4, uuid5

import pytest

from app.infrastructure.store_chat_jobs import ChatJobStore, QueueJobs

pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")

NOW = datetime(2026, 10, 22, 12, 0, tzinfo=UTC)


async def make_job(tx_db, job_type="document", locale="ko"):
    user = uuid4()
    job_id = uuid4()
    await tx_db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name, locale) "
        "VALUES ($1, 'test', $2, 'doc', $3)",
        user,
        str(user),
        locale,
    )
    await tx_db.q().execute(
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


async def counts(tx_db, job_id):
    cards = await tx_db.q().fetchval(
        "SELECT count(*)::int FROM chat_events WHERE job_id = $1 AND type = 'result'", job_id
    )
    notes = await tx_db.q().fetchval(
        "SELECT count(*)::int FROM notifications WHERE id = $1", notification_id(job_id)
    )
    jobs = await tx_db.q().fetchval(
        "SELECT count(*)::int FROM ai_jobs WHERE idempotency_key = $1",
        f"doc-done:{job_id}",
    )
    return cards, notes, jobs


async def test_document_finish_writes_card_and_one_notify_job(tx_db):
    job = await make_job(tx_db)
    result = {"documentId": str(uuid4()), "title": "이력서"}
    await QueueJobs(ChatJobStore(tx_db)).finish_background(job, result, NOW)
    assert await counts(tx_db, job["id"]) == (1, 1, 0)
    card = await tx_db.q().fetchrow(
        "SELECT payload FROM chat_events WHERE job_id = $1 AND type = 'result'", job["id"]
    )
    assert card["payload"]["documentId"] == result["documentId"]
    assert card["payload"]["a2ui"]["v0.9.1"]["messages"]
    note = await tx_db.q().fetchrow(
        "SELECT type, title, body, target, pushed_at FROM notifications WHERE id = $1",
        notification_id(job["id"]),
    )
    assert note["type"] == "AI_DONE"
    assert note["title"] == "서류가 준비됐어요"
    assert note["target"] == {"kind": "document", "id": result["documentId"]}
    assert note["pushed_at"] is None
    status = await tx_db.q().fetchval("SELECT status FROM ai_jobs WHERE id = $1", job["id"])
    assert status == "DONE"


async def test_an_english_account_gets_english_completion_text(tx_db):
    job = await make_job(tx_db, locale="en")
    result = {"documentId": str(uuid4()), "title": "이력서"}
    await QueueJobs(ChatJobStore(tx_db)).finish_background(job, result, NOW)
    card = await tx_db.q().fetchrow(
        "SELECT payload FROM chat_events WHERE job_id = $1 AND type = 'result'", job["id"]
    )
    assert card["payload"]["heading"] == "Document saved"
    assert card["payload"]["title"] == "이력서"
    assert card["payload"]["lang"] == "en"
    note = await tx_db.q().fetchrow(
        "SELECT title, body FROM notifications WHERE id = $1", notification_id(job["id"])
    )
    assert note["title"] == "Your document is ready"
    assert note["body"] == "이력서"

    bare = await make_job(tx_db, "ingest", "en")
    await QueueJobs(ChatJobStore(tx_db)).finish_background(bare, {}, NOW)
    bare_card = await tx_db.q().fetchrow(
        "SELECT payload FROM chat_events WHERE job_id = $1 AND type = 'result'", bare["id"]
    )
    assert bare_card["payload"]["heading"] == "Material read"
    assert bare_card["payload"]["title"] == "Material"
    bare_note = await tx_db.q().fetchrow(
        "SELECT title, body FROM notifications WHERE id = $1", notification_id(bare["id"])
    )
    assert bare_note["title"] == "Your material is ready"
    assert bare_note["body"] == ""


async def test_repeating_the_completion_does_not_duplicate(tx_db):
    job = await make_job(tx_db, "ingest")
    result = {"nodes": 3}
    queue = QueueJobs(ChatJobStore(tx_db))
    await queue.finish_background(job, result, NOW)
    await queue.finish_background(job, result, NOW)
    assert await counts(tx_db, job["id"]) == (1, 1, 0)
