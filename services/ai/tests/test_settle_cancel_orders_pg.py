"""The end of a run beside the cancel of its job, in every order, on a migrated Postgres
(BILLING_PG_URL): the hold is closed once and the usage is charged once.
"""

from types import SimpleNamespace

import pytest

from app.infrastructure.store_chat_jobs import ChatJobStore
from app.queue.admin import AdminJobs
from app.queue.credits import settle_job
from tests.credit_helpers import NOW, available, grant, job, write_offs
from tests.orders import every_order

pytest.importorskip("asyncpg")

GRANT, HOLD, USED = 1000, 80, 30


async def finish(jid, conn):
    store = SimpleNamespace(db=SimpleNamespace(q=lambda: conn))
    await ChatJobStore.worker_finish(store, jid, None, NOW)
    await settle_job(conn, jid, NOW)
    return "finished"


async def cancel(jid, conn):
    return "cancelled" if await AdminJobs(conn).cancel(jid, NOW) else "too late"


@pytest.mark.parametrize("cancel_held", [False, True])
async def test_a_hold_is_settled_or_released_once(credit_db, cancel_held):
    pool, new_user, _ = credit_db

    async def prepare():
        user = await new_user()
        await grant(pool, GRANT, user=user)
        return user, await job(pool, user, HOLD, USED)

    async def finishing(made, conn):
        return await finish(made[1], conn)

    async def cancelling(made, conn):
        return await cancel(made[1], conn)

    held, free = (cancelling, finishing) if cancel_held else (finishing, cancelling)
    orders = 0
    async for (user, jid), line, first, second in every_order(pool, prepare, held, free):
        orders += 1
        cancelled = (first if cancel_held else second) == "cancelled"
        status = await pool.fetchval("SELECT status FROM ai_jobs WHERE id = $1", jid)
        holds = await pool.fetch(
            "SELECT status, settled_micro FROM credit_reservations WHERE job_id = $1", jid)
        line = f"{line}: {first}, {second}, job {status}, hold {[dict(row) for row in holds]}"
        print(line)
        assert status == ("CANCELLED" if cancelled else "DONE"), line
        assert len(holds) == 1 and holds[0]["status"] in ("SETTLED", "RELEASED"), line
        assert holds[0]["settled_micro"] == USED, line
        assert await available(pool, user) == GRANT - USED, line
        assert await write_offs(pool, "user_id", user) == [], line
    assert orders > 1
