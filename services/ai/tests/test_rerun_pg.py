"""A job that runs again after a stop does not do its saved step twice, on a migrated Postgres.

CI test-db sets BILLING_PG_URL; elsewhere these tests skip.
"""

import os
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.workers.handlers.ingest import make_ingest

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=4)
    try:
        yield DB(pool)
    finally:
        await pool.close()


async def seed_user(db):
    user = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name, plan) VALUES ($1, 'test', $2, 'a', 'PRO')",
        user, str(user))
    return user


def job_ctx(user, payload, job_id=None):
    async def heartbeat():
        pass

    return SimpleNamespace(job={"id": job_id or uuid4(), "user_id": str(user), "payload": payload}, heartbeat=heartbeat)


async def count(db, sql, *args) -> int:
    return await db.q().fetchval(sql, *args)


async def test_a_profile_fill_run_again_keeps_its_version_and_parses_no_second_draft(db):
    user = await seed_user(db)
    source, document = uuid4(), uuid4()
    await db.q().execute(
        "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, ocr_text, text_quality) "
        "VALUES ($1, $2, 'a.pdf', 'application/pdf', 1, $3, 'p', $4, 'READABLE')",
        source, user, str(source), "경력\n결제 서버 장애를 줄인 백엔드 엔지니어입니다. " * 5)
    await db.q().execute(
        "INSERT INTO documents (id, user_id, title, kind, template, status) VALUES ($1, $2, 't', 'HUB_PROFILE', 'SIMPLE', 'DRAFT')",
        document, user)
    parsed = []

    async def parse_draft(text, **_kwargs):
        parsed.append(text)
        return {}

    ingest = make_ingest(db.q, None, None, parse_draft=parse_draft)
    ctx = job_ctx(user, {"sourceId": str(source), "profileDocumentId": str(document)})
    # The first run's result is dropped, as when the worker stops before it ends the job.
    await ingest(ctx)
    assert await ingest(ctx) == {"documentId": str(document)}
    assert len(parsed) == 1
    assert await count(db, "SELECT count(*) FROM document_versions WHERE document_id = $1", document) == 1
