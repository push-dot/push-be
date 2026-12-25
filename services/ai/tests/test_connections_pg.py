"""The connected services of a user, read from a migrated Postgres."""

import os
import uuid
from types import SimpleNamespace

import pytest

from app.harness.personal.connections import unconnected

URL = os.environ.get("BILLING_PG_URL") or os.environ.get("RAG_PG_URL")


@pytest.mark.skipif(not URL, reason="set BILLING_PG_URL to a migrated Postgres")
async def test_only_a_live_connection_counts():
    import asyncpg

    pg = await asyncpg.connect(URL)
    work = pg.transaction()
    await work.start()
    try:
        user = uuid.uuid4()
        db = SimpleNamespace(q=lambda: pg)
        await pg.execute("INSERT INTO users (id, display_name, email, provider, created_at) "
                         "VALUES ($1, 'c', $2, 'google', now())", user, f"{user}@example.com")
        assert await unconnected(db, user) == ["gmail", "calendar", "drive", "notion", "github"]
        await pg.execute(
            "INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce, scopes, created_at, updated_at) "
            "VALUES ($1, '', '', '[\"https://www.googleapis.com/auth/calendar.events.owned\"]', now(), now())", user)
        await pg.execute(
            "INSERT INTO google_drive_connections (user_id, access_ciphertext, access_nonce, needs_reauth, created_at, updated_at) "
            "VALUES ($1, '', '', true, now(), now())", user)
        await pg.execute("INSERT INTO github_installations (user_id, installation_id, created_at, deleted_at) "
                         "VALUES ($1, 990011, now(), now())", user)
        assert await unconnected(db, str(user)) == ["gmail", "notion", "github"]
    finally:
        await work.rollback()
        await pg.close()
