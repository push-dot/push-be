"""The push after a hiding ends: marked when it went out, and a push service outage loses only the push."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.account_purge import unhide
from app.workers.handlers.notify import ExpoUnavailable

pytestmark = pytest.mark.skipif(
    not os.environ.get("BILLING_PG_URL"), reason="BILLING_PG_URL is not set")


async def _hidden_post(pool):
    user, post = uuid4(), uuid4()
    await pool.execute("INSERT INTO users (id, provider, provider_subject, display_name) "
                       "VALUES ($1, 'test', $2, 'a')", user, str(user))
    await pool.execute("INSERT INTO user_devices (user_id, token, platform, app) "
                       "VALUES ($1, $2, 'ios', 'push')", user, str(uuid4()))
    await pool.execute(
        "INSERT INTO posts (id, user_id, category, title, body, hidden_at, hidden_until) "
        "VALUES ($1, $2, 'daily', 't', 'b', now() - interval '2 days', now() - interval '1 day')",
        post, user)
    return user


async def _pushed(pool, user):
    return await pool.fetchval(
        "SELECT pushed_at IS NOT NULL FROM notifications WHERE user_id = $1", user)


@pytest.fixture
async def pool():
    asyncpg = pytest.importorskip("asyncpg")
    from app.db import _init_conn

    made = await asyncpg.create_pool(
        os.environ["BILLING_PG_URL"], init=_init_conn, min_size=0, max_size=2)
    try:
        yield made
    finally:
        await made.close()


async def test_a_sent_notice_is_marked_as_pushed(pool):
    user = await _hidden_post(pool)

    async def push(messages, counter):
        return True

    await unhide(pool, push)
    assert await _pushed(pool, user) is True


async def test_a_push_outage_leaves_the_notice_and_does_not_fail_the_run(pool):
    user = await _hidden_post(pool)

    async def push(messages, counter):
        raise ExpoUnavailable()

    await unhide(pool, push)
    assert await _pushed(pool, user) is False
