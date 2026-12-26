"""While a company is being deleted, its postings are closed to the match and the upcoming lines and
its unanswered offer has no name for the receiver; the way back restores both. Real Postgres
(BILLING_PG_URL)."""

from __future__ import annotations

import os
from datetime import datetime, timedelta
from uuid import uuid4

import pytest

from app.harness import card_rows
from app.harness.personal import upcoming
from app.harness.personal.resume import material
from app.infrastructure.posting_match import POSTING_MATCH_SQL

_VECTOR = "[" + ",".join(["1"] + ["0"] * 1023) + "]"


@pytest.fixture
async def pool():
    url = os.environ.get("BILLING_PG_URL")
    if not url:
        pytest.skip("BILLING_PG_URL not set")
    asyncpg = pytest.importorskip("asyncpg")
    made = await asyncpg.create_pool(url, min_size=1, max_size=2)
    yield made
    await made.close()


async def _person(pool):
    uid = uuid4()
    await pool.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'email', $2, 'a')", uid, str(uid))
    return uid


async def _node(pool, user, company, source_type, source):
    await pool.execute(
        "INSERT INTO rag_nodes (id, user_id, company_id, source_type, source_id, seq, text, embedding, "
        "embedding_model) VALUES ($1, $2, $6, $3, $4, 0, 't', $5::text::vector, 'm')",
        uuid4(), user, source_type, source, _VECTOR, company)


async def _posting(pool, company, title):
    posting = uuid4()
    await pool.execute(
        "INSERT INTO job_postings (id, company_id, company, title, job_category, career_min, "
        "location, employment_type, description, status, deadline) VALUES ($1, $2, 'c', $3, 'dev', "
        "0, 'Seoul', 'full_time', 'd', 'OPEN', (now() AT TIME ZONE 'Asia/Seoul')::date + 1)",
        posting, company, title)
    await _node(pool, None, company, "posting", posting)
    return posting


async def test_match_upcoming_material_and_offer_reads(pool):
    person, sender = await _person(pool), await _person(pool)
    leaving, staying = uuid4(), uuid4()
    for company in (leaving, staying):
        await pool.execute("INSERT INTO companies (id, name) VALUES ($1, 'c')", company)
    gone = await _posting(pool, leaving, "gone-posting")
    stays = await _posting(pool, staying, "stays-posting")
    await _node(pool, person, None, "evidence", uuid4())
    for posting in (gone, stays):
        await pool.execute(
            "INSERT INTO bookmarks (user_id, posting_id, created_at) VALUES ($1, $2, now())",
            person, posting)
    offer = uuid4()
    await pool.execute(
        "INSERT INTO offers (id, sender_id, profile_user_id, message, status, created_at, "
        "company_id) VALUES ($1, $2, $3, 'join', 'SENT', now(), $4)",
        offer, sender, person, leaving)
    today = datetime.now(upcoming.KST).date()

    class Db:
        def q(self):
            return pool

    async def seen():
        matched = await pool.fetch(POSTING_MATCH_SQL, person, ["evidence"], None, 60)
        deadlines = await pool.fetch(upcoming._DEADLINES, person, today, today + timedelta(days=3))
        active = await upcoming.active_work_lines(Db(), person) or ""
        name = await pool.fetchrow(card_rows._NAMES["offer_id"][1], offer, person)
        ids = {gone, stays}
        return (
            {row["id"] for row in matched} & ids,
            {row["id"] for row in deadlines},
            [title for title in ("gone-posting", "stays-posting") if title in active],
            name is not None,
            # A closed posting is read by its id, so this one is too.
            await pool.fetchrow(material._POSTING, gone) is not None,
        )

    before = ({gone, stays}, {gone, stays}, ["gone-posting", "stays-posting"], True, True)
    try:
        assert await seen() == before
        await pool.execute(
            "UPDATE companies SET deletion_requested_at = now() WHERE id = $1", leaving)
        assert await seen() == ({stays}, {stays}, ["stays-posting"], False, True)
        await pool.execute(
            "UPDATE companies SET deletion_requested_at = NULL WHERE id = $1", leaving)
        assert await seen() == before
    finally:
        await pool.execute("DELETE FROM users WHERE id = ANY($1::uuid[])", [person, sender])
        await pool.execute("DELETE FROM rag_nodes WHERE source_id = ANY($1::uuid[])", [gone, stays])
        await pool.execute("DELETE FROM job_postings WHERE id = ANY($1::uuid[])", [gone, stays])
        await pool.execute("DELETE FROM companies WHERE id = ANY($1::uuid[])", [leaving, staying])
