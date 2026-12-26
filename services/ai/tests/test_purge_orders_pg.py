"""Cancelling a deletion beside the purge of that account, on a migrated Postgres (BILLING_PG_URL).

A sign-in clears deletion_requested_at; the purge deletes what has waited 30 days. Each is one
statement, so there are two orders: one holds its transaction open while the other runs. The purge
skips a row that is held, so a later pass is run too.
"""

import asyncio
import os
import uuid

import pytest

from app.account_purge import COMPANY_PURGE_SQL, PURGE_SQL

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")

ROWS = {
    "users": (
        "INSERT INTO users (id, provider, provider_subject, display_name, deletion_requested_at) "
        "VALUES ($1, 'test', $1::uuid::text, 'u', now() - interval '31 days')",
        PURGE_SQL,
    ),
    "companies": (
        "INSERT INTO companies (id, name, deletion_requested_at) "
        "VALUES ($1, 'c', now() - interval '31 days')",
        COMPANY_PURGE_SQL,
    ),
}


async def waiting_or_done(conn, task):
    for _ in range(100):
        await asyncio.sleep(0.02)
        if task.done() or await conn.fetchval(
            "SELECT 1 FROM pg_stat_activity "
            "WHERE datname = current_database() AND wait_event_type = 'Lock' LIMIT 1"
        ):
            return


@pytest.fixture
async def marked(request):
    """A row marked 31 days ago, and three connections: one to hold, one to run beside it, one to look."""
    insert, _ = ROWS[request.param]
    row = uuid.uuid4()
    held, other, watch = [await asyncpg.connect(URL) for _ in range(3)]
    try:
        await watch.execute(insert, row)
        yield request.param, row, held, other, watch
    finally:
        await watch.execute(f"DELETE FROM {request.param} WHERE id = $1", row)
        for conn in (held, other, watch):
            await conn.close()


def cancel_of(table):
    return (
        f"UPDATE {table} SET deletion_requested_at = NULL "
        "WHERE id = $1 AND deletion_requested_at IS NOT NULL"
    )


async def kept(watch, table, row):
    return await watch.fetchval(f"SELECT count(*) FROM {table} WHERE id = $1", row)


async def beside(held, other, watch, first, second):
    """`first` keeps its transaction open while `second` runs as far as it can."""
    tx = held.transaction()
    await tx.start()
    first_done = await held.execute(*first)
    running = asyncio.ensure_future(other.execute(*second))
    await waiting_or_done(watch, running)
    await tx.commit()
    return first_done, await running


@pytest.mark.parametrize("marked", ROWS, indirect=True)
async def test_a_deletion_cancelled_as_the_purge_starts_keeps_the_row(marked):
    table, row, held, other, watch = marked
    purge = (ROWS[table][1], "30 days")
    cancelled, _ = await beside(held, other, watch, (cancel_of(table), row), purge)
    await watch.execute(*purge)
    assert (cancelled, await kept(watch, table, row)) == ("UPDATE 1", 1)


@pytest.mark.parametrize("marked", ROWS, indirect=True)
async def test_a_cancel_after_the_purge_took_the_row_finds_nothing(marked):
    table, row, held, other, watch = marked
    purge = (ROWS[table][1], "30 days")
    _, cancelled = await beside(held, other, watch, purge, (cancel_of(table), row))
    assert (cancelled, await kept(watch, table, row)) == ("UPDATE 0", 0)


@pytest.mark.parametrize("marked", ROWS, indirect=True)
async def test_a_row_in_use_and_not_cancelled_is_deleted_by_the_next_pass(marked):
    table, row, held, other, watch = marked
    purge = (ROWS[table][1], "30 days")
    lock = (f"SELECT 1 FROM {table} WHERE id = $1 FOR SHARE", row)
    await beside(held, other, watch, lock, purge)
    assert await kept(watch, table, row) == 1
    await watch.execute(*purge)
    assert await kept(watch, table, row) == 0
