"""Every approval kind the code accepts can be stored on a migrated Postgres (BILLING_PG_URL)."""

from __future__ import annotations

import os
from datetime import UTC, datetime
from uuid import uuid4

import pytest

from app.domain.entities.operations import APPROVAL_KINDS, Approval
from app.infrastructure.store_operations import ApprovalStore

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


@pytest.fixture
async def conn():
    from app.db import _init_conn

    conn = await asyncpg.connect(URL)
    await _init_conn(conn)
    tx = conn.transaction()
    await tx.start()
    try:
        yield conn
    finally:
        await tx.rollback()
        await conn.close()


@pytest.mark.parametrize("kind", sorted(APPROVAL_KINDS))
async def test_a_kind_the_api_accepts_is_stored(conn, kind):
    from app.db import DB

    class _Pool:
        async def execute(self, *args):
            return await conn.execute(*args)

        async def fetchrow(self, *args):
            return await conn.fetchrow(*args)

    user = uuid4()
    await conn.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'test', $2, 'approvals')",
        user,
        str(user),
    )
    store = ApprovalStore(DB(_Pool()))
    now = datetime.now(UTC)
    approval = Approval(
        id=uuid4(), user_id=user, kind=kind, target_id=uuid4(), payload_hash="0" * 64,
        created_at=now, updated_at=now,
    )
    await store.create(approval)
    assert (await store.get(user, approval.id)).kind == kind
