"""A company chat PDF with a registration number leaves its masked text behind, on a real Postgres."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.infrastructure import store_evidence
from app.infrastructure.store_evidence import AttachmentStore

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")
MASKED = "이름 홍길동 900101-1******"


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    try:
        yield DB(pool)
    finally:
        await pool.close()


@pytest.fixture
def bucket(monkeypatch):
    kept: dict[str, bytes] = {}

    async def put(key, data, _content_type):
        kept[key] = data

    async def delete(key):
        kept.pop(key, None)

    monkeypatch.setattr(store_evidence, "put_object", put)
    monkeypatch.setattr(store_evidence, "delete_object", delete)
    return kept


async def company_chat(db):
    user = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'rrn')",
        user, str(user))
    company = uuid4()
    await db.q().execute("INSERT INTO companies (id, name) VALUES ($1, 'c')", company)
    conversation = uuid4()
    await db.q().execute(
        "INSERT INTO conversations (id, user_id, title, company_id) VALUES ($1, $2, '채용', $3)",
        conversation, user, company)
    return conversation, company


async def attach(db, conversation, company, key, name="이력서.pdf"):
    attachment = uuid4()
    await db.q().execute(
        "INSERT INTO conversation_attachments (id, conversation_id, company_id, file_name, mime_type, "
        "object_key, size) VALUES ($1, $2, $3, $4, 'application/pdf', $5, 4)",
        attachment, conversation, company, name, key)
    return attachment


async def test_masked_text_replaces_the_file_and_the_pdf_is_gone(db, bucket):
    conversation, company = await company_chat(db)
    key = f"attachments/{conversation}/original"
    bucket[key] = b"%PDF"
    attachment = await attach(db, conversation, company, key)

    await AttachmentStore(db).drop_original(attachment, MASKED)

    row = await db.q().fetchrow(
        "SELECT * FROM conversation_attachments WHERE id = $1", attachment)
    assert (row["file_name"], row["mime_type"], row["size"]) == (
        "이력서.txt", "text/plain", len(MASKED.encode()))
    assert row["object_key"] == f"attachments/{conversation}/{attachment}-masked"
    assert bucket[row["object_key"]].decode() == MASKED
    assert key not in bucket
    assert await db.q().fetchval(
        "SELECT count(*) FROM file_purges WHERE object_key = $1", key) == 1


async def test_a_second_call_with_the_same_id_changes_nothing(db, bucket):
    conversation, company = await company_chat(db)
    key = f"attachments/{conversation}/original"
    bucket[key] = b"%PDF"
    attachment = await attach(db, conversation, company, key)
    store = AttachmentStore(db)

    await store.drop_original(attachment, MASKED)
    before = await db.q().fetchrow(
        "SELECT * FROM conversation_attachments WHERE id = $1", attachment)
    bucket_before = dict(bucket)
    purges_before = await db.q().fetchval("SELECT count(*) FROM file_purges")

    await store.drop_original(attachment, MASKED)

    after = await db.q().fetchrow(
        "SELECT * FROM conversation_attachments WHERE id = $1", attachment)
    assert dict(after) == dict(before)
    assert bucket == bucket_before
    assert await db.q().fetchval("SELECT count(*) FROM file_purges") == purges_before
