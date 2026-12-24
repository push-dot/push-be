"""One transaction per migration file, with a lock wait and another try, on a migrated Postgres.

CI test-db sets BILLING_PG_URL; elsewhere these tests skip.
"""

import asyncio
import os
from uuid import uuid4

import pytest

from app import db as dbmod

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


class Scratch:
    """Migration files and tables of one test, under one random name."""

    def __init__(self, pool, path):
        self.pool, self.path, self.tag = pool, path, uuid4().hex

    def table(self, letter):
        return f"mig_{letter}_{self.tag}"

    def file(self, number, sql):
        name = f"9999_{self.tag}_{number}.sql"
        (self.path / name).write_text(sql)
        return name

    async def run(self):
        await dbmod.run_migrations(self.pool, str(self.path))

    async def recorded(self):
        rows = await self.pool.fetch(
            "SELECT name FROM schema_migrations WHERE name LIKE $1 ORDER BY name",
            f"9999_{self.tag}%",
        )
        return [row["name"] for row in rows]

    async def exists(self, letter):
        return await self.pool.fetchval("SELECT to_regclass($1) IS NOT NULL", self.table(letter))


@pytest.fixture
async def scratch(tmp_path, monkeypatch):
    monkeypatch.setattr(dbmod, "_MIGRATION_LOCK_TIMEOUT", "200ms", raising=False)
    monkeypatch.setattr(dbmod, "_MIGRATION_RETRY_S", 0.05, raising=False)
    pool = await asyncpg.create_pool(URL, min_size=0, max_size=3)
    s = Scratch(pool, tmp_path)
    try:
        yield s
    finally:
        await pool.execute("DELETE FROM schema_migrations WHERE name LIKE $1", f"9999_{s.tag}%")
        for letter in "ab":
            await pool.execute(f"DROP TABLE IF EXISTS {s.table(letter)}")
        await pool.close()


async def test_a_failing_file_leaves_the_files_before_it_applied(scratch):
    first = scratch.file(1, f"CREATE TABLE {scratch.table('a')} (n int);")
    scratch.file(2, f"CREATE TABLE {scratch.table('b')} (n int); SELECT 1/0;")
    with pytest.raises(asyncpg.DivisionByZeroError):
        await scratch.run()
    assert await scratch.recorded() == [first]
    assert await scratch.exists("a")
    assert not await scratch.exists("b")


async def test_a_locked_file_is_tried_again(scratch, monkeypatch):
    await scratch.pool.execute(f"CREATE TABLE {scratch.table('a')} (n int)")
    name = scratch.file(1, f"ALTER TABLE {scratch.table('a')} ADD COLUMN m int;")
    tried = asyncio.Event()
    monkeypatch.setattr(dbmod, "print", lambda *a, **k: tried.set(), raising=False)
    async with scratch.pool.acquire() as holder:
        lock = holder.transaction()
        await lock.start()
        await holder.execute(f"LOCK TABLE {scratch.table('a')} IN ACCESS SHARE MODE")
        run = asyncio.create_task(scratch.run())
        try:
            await asyncio.wait_for(tried.wait(), 4)
        finally:
            await lock.rollback()
            if not tried.is_set():
                run.cancel()
        await run
    assert await scratch.recorded() == [name]


async def test_a_lock_that_never_comes_free_is_raised_after_the_last_try(scratch, monkeypatch):
    monkeypatch.setattr(dbmod, "_MIGRATION_TRIES", 3, raising=False)
    await scratch.pool.execute(f"CREATE TABLE {scratch.table('a')} (n int)")
    a, b = scratch.table("a"), scratch.table("b")
    scratch.file(1, f"CREATE TABLE {b} (n int); ALTER TABLE {a} ADD COLUMN m int;")
    async with scratch.pool.acquire() as holder, holder.transaction():
        await holder.execute(f"LOCK TABLE {scratch.table('a')} IN ACCESS SHARE MODE")
        with pytest.raises(asyncpg.LockNotAvailableError):
            await asyncio.wait_for(scratch.run(), 4)
    assert await scratch.recorded() == []
    assert not await scratch.exists("b")


async def test_two_runs_at_the_same_time_apply_each_file_once(scratch):
    table = scratch.table("a")
    names = [
        scratch.file(
            1, f"CREATE TABLE {table} (n int); INSERT INTO {table} VALUES (1); SELECT pg_sleep(.3);"
        ),
        scratch.file(2, f"INSERT INTO {table} VALUES (2);"),
    ]
    await asyncio.gather(scratch.run(), scratch.run())
    assert await scratch.recorded() == names
    assert [r["n"] for r in await scratch.pool.fetch(f"SELECT n FROM {table} ORDER BY n")] == [1, 2]
