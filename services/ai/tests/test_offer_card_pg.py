"""The approval card of a sent offer, for a sender in its company, on a migrated Postgres (BILLING_PG_URL)."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.harness import card_rows as cards

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


async def test_the_offer_card_is_for_the_receiver_and_a_sender_in_the_offers_company():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    company, sender, receiver, offer = uuid4(), uuid4(), uuid4(), uuid4()
    db = DB(pool)

    async def named(user) -> bool:
        try:
            await cards._named(db, user, "offer_id", str(offer))
        except cards.MissingItem:
            return False
        return True

    try:
        for user, employer in ((sender, True), (receiver, False)):
            await pool.execute(
                "INSERT INTO users (id, provider, provider_subject, display_name, is_employer) "
                "VALUES ($1, 'test', $2, 'card', $3)", user, str(user), employer)
        await pool.execute("INSERT INTO companies (id, name) VALUES ($1, 'c')", company)
        await pool.execute(
            "INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'MEMBER')",
            company, sender)
        await pool.execute(
            "INSERT INTO offers (id, sender_id, profile_user_id, message, company_id) "
            "VALUES ($1, $2, $3, 'm', $4)", offer, sender, receiver, company)
        assert [await named(sender), await named(receiver)] == [True, True]

        await pool.execute("DELETE FROM company_members WHERE user_id = $1", sender)
        assert [await named(sender), await named(receiver)] == [False, True]

        await pool.execute("UPDATE offers SET company_id = NULL WHERE id = $1", offer)
        assert await named(sender) is False

        await pool.execute("UPDATE users SET is_employer = false WHERE id = $1", sender)
        assert await named(sender) is True
    finally:
        await pool.execute("DELETE FROM offers WHERE id = $1", offer)
        await pool.execute("DELETE FROM users WHERE id = ANY($1::uuid[])", [sender, receiver])
        await pool.execute("DELETE FROM companies WHERE id = $1", company)
        await pool.close()
