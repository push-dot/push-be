"""Every order of two pieces of work on two connections: the twin of core-api test-support/orders.ts.

`held` stops before its first statement, its second, and so on to its last, while `free` runs as far
as it can. When `free` waits for a lock that `held` has, `held` goes on. `prepare` makes new rows.
"""

import asyncio

_WAITING = (
    "SELECT 1 FROM pg_stat_activity "
    "WHERE datname = current_database() AND wait_event_type = 'Lock' LIMIT 1"
)
_STATEMENTS = ("execute", "fetch", "fetchrow", "fetchval")


class _Gated:
    def __init__(self, conn, before):
        self._conn, self._before = conn, before

    def __getattr__(self, name):
        real = getattr(self._conn, name)
        if name not in _STATEMENTS:
            return real

        async def statement(sql, *args):
            await self._before(sql)
            return await real(sql, *args)

        return statement


async def _blocked(pool, running):
    seen = 0
    for _ in range(100):
        await asyncio.wait({running}, timeout=0.02)
        if running.done():
            return
        # Five in a row: a lock held for a moment by another file's statement is not this one.
        seen = seen + 1 if await pool.fetchval(_WAITING) else 0
        if seen == 5:
            return


class _Gate:
    """Stops the statement number `at` until released."""

    def __init__(self, at):
        self.at, self.count, self.statement = at, 0, ""
        self.reached, self.release = asyncio.Event(), asyncio.Event()

    async def before(self, sql):
        self.count += 1
        if self.count - 1 == self.at:
            self.statement = " ".join(sql.split())[:60]
            self.reached.set()
            await self.release.wait()


async def every_order(pool, prepare, held, free):
    """Yields (made, line, held result, free result)."""
    at = 0
    while True:
        made = await prepare()
        gate = _Gate(at)
        async with pool.acquire() as first_conn, pool.acquire() as second_conn:
            first = asyncio.ensure_future(held(made, _Gated(first_conn, gate.before)))
            reached = asyncio.ensure_future(gate.reached.wait())
            await asyncio.wait({first, reached}, return_when=asyncio.FIRST_COMPLETED)
            if not gate.reached.is_set():
                reached.cancel()
                await first
                return
            second = asyncio.ensure_future(free(made, second_conn))
            await _blocked(pool, second)
            gate.release.set()
            done = await first, await second
        yield made, f'held before {at} "{gate.statement}"', *done
        at += 1
