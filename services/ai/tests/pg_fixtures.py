"""Fixtures that more than one test file uses, loaded by tests/conftest.py so no test imports one.

asyncpg is imported inside the fixtures: the CI job test-ai runs without it.
"""

from __future__ import annotations

import logging
import os
from uuid import uuid4

import httpx
import pytest
import redis.asyncio

import app.db
import app.queue.worker
from app.domain.services import ai as ai_service
from app.framework import models
from app.harness import model, model_call
from app.workers import dispatcher_main
from tests.conn_pool import ConnPool
from tests.provider_turn import shorten
from tests.worker_fakes import Env, FakeClient, FakePool, FakeRedis, FakeWorker


@pytest.fixture
async def credit_db():
    """(pool, new user, new company) on the migrated database; what they made is deleted after."""
    url = os.environ.get("BILLING_PG_URL")
    if not url:
        pytest.skip("BILLING_PG_URL not set")
    asyncpg = pytest.importorskip("asyncpg")
    pool = await asyncpg.create_pool(url, min_size=1, max_size=4)
    users, companies = [], []

    async def user():
        uid = uuid4()
        await pool.execute(
            "INSERT INTO users (id, provider, provider_subject, display_name) "
            "VALUES ($1, 'email', $2, 'a')",
            uid, str(uid))
        users.append(uid)
        return uid

    async def company(member):
        cid = uuid4()
        await pool.execute("INSERT INTO companies (id, name) VALUES ($1, 'c')", cid)
        await pool.execute(
            "INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'ADMIN')",
            cid, member)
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


@pytest.fixture
async def tx_db():
    """A DB on one connection, inside a transaction that is rolled back."""
    asyncpg = pytest.importorskip("asyncpg")
    conn = await asyncpg.connect(os.environ["BILLING_PG_URL"])
    await app.db._init_conn(conn)
    tx = conn.transaction()
    await tx.start()
    try:
        yield app.db.DB(ConnPool(conn))
    finally:
        await tx.rollback()
        await conn.close()


@pytest.fixture
async def chat_pool():
    asyncpg = pytest.importorskip("asyncpg")
    made = await asyncpg.create_pool(os.environ["BILLING_PG_URL"], min_size=1, max_size=4)
    yield made
    await made.close()


@pytest.fixture
def short_waits(monkeypatch, caplog):
    shorten(monkeypatch)
    # No test with it is about a late provider: the first call of a process imports for over 1 s.
    for owner, name in ((models, "_TIMEOUT_SECONDS"), (model_call, "FIRST_CHUNK_TIMEOUT_S"),
                        (model_call, "CHUNK_IDLE_TIMEOUT_S")):
        monkeypatch.setattr(owner, name, 30.0)
    monkeypatch.setattr(model, "_CALL_TIMEOUT_SECONDS", 60)
    caplog.set_level(logging.INFO, logger="app.framework.turn_times")


@pytest.fixture
def at_once(monkeypatch):
    """The late charge of a turn reads OpenRouter's record without waiting."""
    monkeypatch.setenv("QUEUE_BACKEND", "redis")
    monkeypatch.setattr(ai_service, "_RECORD_DELAYS_S", (0, 0, 0, 0))


@pytest.fixture
def flat_fit(monkeypatch):
    async def fake(*_args, **_kwargs):
        return {"fitScore": 5.0, "parts": {}, "topGap": "도메인", "plan": "FREE"}

    monkeypatch.setattr("app.framework.fit_judge.judge_fit", fake)


@pytest.fixture
def worker_env(monkeypatch):
    """The process entrypoints with fakes: no Redis, Postgres or network."""
    Env.made = {}
    FakeWorker.fail = None
    pool = FakePool()

    async def create_pool(url):
        Env.made["db_url"] = url
        return pool

    monkeypatch.setattr(redis.asyncio, "Redis", FakeRedis)
    monkeypatch.setattr(dispatcher_main, "Redis", FakeRedis)
    monkeypatch.setattr(httpx, "AsyncClient", FakeClient)
    monkeypatch.setattr(app.db, "create_pool", create_pool)
    monkeypatch.setattr(app.queue.worker, "Worker", FakeWorker)
    monkeypatch.setenv("REDIS_URL", "redis://fake:6379/0")
    monkeypatch.setenv("DATABASE_URL", "postgresql://fake/db")
    for name in ("QUEUE_GROUP", "QUEUE_CONSUMER", "QUEUE_CONCURRENCY", "SERVE_API",
                 "EXPO_ACCESS_TOKEN", "DISPATCH_SECRET", "ADMIN_TOKEN", "ADMIN_TOKENS",
                 "DISCORD_ALERT_WEBHOOK_URL", "ALERT_EMAIL_TO", "RESEND_API_KEY", "MAIL_FROM",
                 "CORE_ORIGIN", "INTERNAL_JOB_TOKEN", "INTERNAL_API_SECRET"):
        monkeypatch.delenv(name, raising=False)
    Env.made["pool"] = pool
    return Env.made
