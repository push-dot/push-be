"""A company's reads find only an application sent with the apply button (real Postgres)."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.infrastructure.store_jobs import ReferenceSampleStore
from push_agent.harness.tools import _STAGE_DISPLAY_SQL
from push_agent.infrastructure.store_employer import EmployerStore

pytestmark = pytest.mark.skipif(
    not os.environ.get("BILLING_PG_URL"), reason="BILLING_PG_URL is not set")


@pytest.fixture
async def world():
    asyncpg = pytest.importorskip("asyncpg")
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(
        os.environ["BILLING_PG_URL"], init=_init_conn, min_size=0, max_size=1)
    db = DB(pool)
    names = ("user", "company", "posting", "job", "sent", "record", "conv")
    ids = {name: uuid4() for name in names}
    run = db.q().execute
    await run("INSERT INTO users (id, provider, provider_subject, display_name) "
              "VALUES ($1, 'test', $2, 'a')", ids["user"], str(ids["user"]))
    await run("INSERT INTO companies (id, name) VALUES ($1, 'c')", ids["company"])
    await run("INSERT INTO job_postings (id, company, title, job_category, career_min, location, "
              "employment_type, description, company_id) "
              "VALUES ($1, 'c', 'role', 'dev', 0, 'Seoul', 'full_time', 'd', $2)",
              ids["posting"], ids["company"])
    await run("INSERT INTO jobs (id, user_id, company, title, source_kind, source_text, "
              "source_posting_id) VALUES ($1, $2, 'c', 'role', 'TEXT', 's', $3)",
              ids["job"], ids["user"], ids["posting"])
    for application in (ids["sent"], ids["record"]):
        await run("INSERT INTO applications (id, user_id, job_id, company, title, stage) "
                  "VALUES ($1, $2, $3, 'c', 'role', 'APPLIED')",
                  application, ids["user"], ids["job"])
        await run("INSERT INTO application_snapshots (id, application_id, title, content) "
                  "VALUES ($1, $2, 'cv', 'text')", uuid4(), application)
    await run("INSERT INTO application_events (id, application_id, user_id, type) "
              "VALUES ($1, $2, $3, 'APPLIED')", uuid4(), ids["sent"], ids["user"])
    await run("INSERT INTO conversations (id, user_id, title, company_id) VALUES ($1, $2, 't', $3)",
              ids["conv"], ids["user"], ids["company"])
    try:
        yield db, ids
    finally:
        await pool.close()


async def test_employer_application(world):
    db, ids = world
    store = EmployerStore(db)
    assert await store.application(ids["sent"], ids["company"]) is not None
    assert await store.application(ids["record"], ids["company"]) is None


async def test_employer_snapshots(world):
    db, ids = world
    store = EmployerStore(db)
    assert [s["title"] for s in await store.snapshots(ids["sent"], ids["company"])] == ["cv"]
    assert await store.snapshots(ids["record"], ids["company"]) == []


async def test_stage_display(world):
    db, ids = world

    async def read(application):
        return await db.q().fetchrow(_STAGE_DISPLAY_SQL, application, ids["posting"], ids["conv"])

    assert await read(ids["sent"]) is not None
    assert await read(ids["record"]) is None


async def test_application_owner(world):
    db, ids = world
    store = ReferenceSampleStore(db)
    assert await store.application_owner(ids["sent"], ids["company"]) == ids["user"]
    assert await store.application_owner(ids["record"], ids["company"]) is None
