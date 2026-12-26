"""The AI service writes the first use of an access token. On a migrated Postgres (BILLING_PG_URL)."""

from __future__ import annotations

import os
import uuid

import pytest

from app.db import DB, _init_conn
from app.domain.errors import DomainError
from app.domain.services.auth import AuthService
from app.infrastructure.crypto import token_hash

URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="set BILLING_PG_URL to a migrated Postgres")
asyncpg = pytest.importorskip("asyncpg")


async def test_first_use_is_written_once_and_an_ended_token_is_refused():
    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=1)
    user, token = uuid.uuid4(), uuid.uuid4().hex
    try:
        db = DB(pool)
        await db.q().execute(
            "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'first use')",
            user, str(user))
        session = uuid.uuid4()
        await db.q().execute(
            "INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, created_at) "
            "VALUES ($1, $2, $3, now() + interval '30 days', now())",
            session, user, token_hash(uuid.uuid4().hex))
        await db.q().execute(
            "INSERT INTO access_tokens (id, user_id, token_hash, refresh_token_id, expires_at, created_at) "
            "VALUES ($1, $2, $3, $4, now() + interval '15 minutes', now())",
            uuid.uuid4(), user, token_hash(token), session)
        read = "SELECT first_used_at FROM access_tokens WHERE user_id = $1"
        auth = AuthService(db, "production", "", uuid.uuid4())
        assert await db.q().fetchval(read, user) is None
        await auth.resolve_access_token(token)
        first = await db.q().fetchval(read, user)
        assert first is not None
        await auth.resolve_access_token(token)
        assert await db.q().fetchval(read, user) == first

        # Ended between the read and the write: the write finds no row.
        await db.q().execute("UPDATE access_tokens SET expires_at = 'epoch', first_used_at = NULL WHERE user_id = $1", user)
        assert not await auth.sessions.mark_first_use(token_hash(token))
        assert not await auth.sessions.access_token_alive(token_hash(token))
        with pytest.raises(DomainError):
            await auth.resolve_access_token(token)
    finally:
        await pool.execute("DELETE FROM access_tokens WHERE user_id = $1", user)
        await pool.execute("DELETE FROM refresh_tokens WHERE user_id = $1", user)
        await pool.execute("DELETE FROM users WHERE id = $1", user)
        await pool.close()
