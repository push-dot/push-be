"""Shared reference data on a real Postgres: who may give a sample, and what a row can hold."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.infrastructure import store_jobs
from app.infrastructure.store_jobs import ReferenceSampleStore

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    try:
        yield DB(pool)
    finally:
        await pool.close()


async def person(db, version):
    user = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'ref')",
        user, str(user))
    await db.q().execute(
        "INSERT INTO user_consents (user_id, reference_data, reference_version) VALUES ($1, true, $2)", user, version)
    return user


async def test_no_agreement_counts_while_the_feature_is_not_offered(db):
    assert (await ReferenceSampleStore(db).context(await person(db, "2.0")))["reference_data"] is False


async def test_only_the_new_agreement_counts_and_a_past_connection_is_remembered(db, monkeypatch):
    monkeypatch.setattr(store_jobs, "REFERENCE_AVAILABLE", True)
    store = ReferenceSampleStore(db)
    old = await store.context(await person(db, None))
    assert old["reference_data"] is False

    user = await person(db, "2.0")
    before = await store.context(user)
    assert (before["reference_data"], before["connected"]) == (True, False)
    await db.q().execute(
        "INSERT INTO connection_consents (id, user_id, service, version, language, agreed_at, withdrawn_at) "
        "VALUES ($1, $2, 'notion', '1.0', 'ko', now(), now())", uuid4(), user)
    assert (await store.context(user))["connected"] is True


async def test_a_sample_is_written_and_read_and_has_no_text_column(db, monkeypatch):
    store = ReferenceSampleStore(db)
    user = await person(db, "2.0")
    await store.insert(uuid4(), user, "ops", 3, 60, 60, "FREE", {"has_metric": True}, {"keyword": 1})
    assert await store.list_for_prompt("ops") == [], "nobody reads one while the feature is not offered"
    monkeypatch.setattr(store_jobs, "REFERENCE_AVAILABLE", True)
    (row,) = [r for r in await store.list_for_prompt("ops") if r["source_user_id"] == user]
    assert (row["tenure_years"], row["score_band"], row["features"]) == (3, 60, {"has_metric": True})
    columns = await db.q().fetch(
        "SELECT column_name FROM information_schema.columns "
        "WHERE table_name = 'reference_samples' AND table_schema = current_schema()")
    assert {c["column_name"] for c in columns} == {
        "id", "source_user_id", "job_category", "tenure_years", "fit_score", "score_band",
        "part_scores", "plan", "features", "created_at"}
    await db.q().execute("DELETE FROM users WHERE id = $1", user)
