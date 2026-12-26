"""A Google sync left RUNNING is failed by maintenance. Real Postgres (BILLING_PG_URL), rolled back."""

from __future__ import annotations

import json
import os
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from app.queue.admin import AdminJobs


async def test_only_an_old_running_google_sync_is_failed():
    url = os.environ.get("BILLING_PG_URL")
    if not url:
        pytest.skip("BILLING_PG_URL not set")
    asyncpg = pytest.importorskip("asyncpg")
    conn = await asyncpg.connect(url)
    transaction = conn.transaction()
    await transaction.start()
    try:
        now = datetime.now(UTC)
        user = uuid4()
        await conn.execute(
            "INSERT INTO users (id, email, display_name, provider) VALUES ($1, $2, 'sync', 'EMAIL')",
            user, f"{user}@sync.test")

        async def operation(kind: str, status: str, minutes: int):
            made = uuid4()
            await conn.execute(
                "INSERT INTO operations (id, user_id, type, status, created_at, updated_at) "
                "VALUES ($1, $2, $3, $4, $5, $5)",
                made, user, kind, status, now - timedelta(minutes=minutes))
            return made

        old = await operation("GOOGLE_SYNC", "RUNNING", 16)
        others = [
            await operation("GOOGLE_SYNC", "RUNNING", 14),
            await operation("BROWSER_HANDOVER", "RUNNING", 16),
            await operation("GOOGLE_SYNC", "SUCCEEDED", 16),
        ]

        await AdminJobs(conn).expire_syncs(now)

        row = await conn.fetchrow(
            "SELECT status, error, updated_at FROM operations WHERE id = $1", old)
        assert (row["status"], row["updated_at"]) == ("FAILED", now)
        assert json.loads(row["error"]) == {
            "code": "PROVIDER_ERROR", "message": "google sync did not finish", "retryable": True}
        left = await conn.fetch("SELECT status FROM operations WHERE id = ANY($1::uuid[])", others)
        assert sorted(r["status"] for r in left) == ["RUNNING", "RUNNING", "SUCCEEDED"]
    finally:
        await transaction.rollback()
        await conn.close()
