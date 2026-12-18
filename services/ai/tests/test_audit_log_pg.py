"""Audit partitions, append-only writes and failed model calls on a migrated Postgres.

Runs with BILLING_PG_URL (CI test-db) and skips elsewhere.
"""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.clock import utcnow
from app.db import DB
from app.domain import entities as ent
from app.infrastructure.store_ai import AiUsageStore

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


@pytest.fixture
async def conn():
    connection = await asyncpg.connect(URL)
    tx = connection.transaction()
    await tx.start()
    try:
        yield connection
    finally:
        await tx.rollback()
        await connection.close()


async def test_audit_parent_is_partitioned_and_app_role_cannot_modify(conn):
    partitioned = await conn.fetchval(
        "SELECT EXISTS (SELECT 1 FROM pg_partitioned_table "
        "WHERE partrelid = 'bot_audit_events'::regclass)"
    )
    assert partitioned is True
    granted = await conn.fetchval(
        "SELECT count(*) FROM pg_class c, aclexplode(c.relacl) acl "
        "WHERE c.oid = 'bot_audit_events'::regclass "
        "AND acl.grantee IN (0, (SELECT oid FROM pg_roles WHERE rolname = current_user)) "
        "AND acl.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE')"
    )
    assert granted == 0


async def test_record_writes_keys_not_values_and_rejects_free_text_keys(conn):
    event_id = await conn.fetchval(
        "SELECT record_bot_audit_event($1, 'memory.cross_bot_read', 'bot_turn', "
        "'tool.execute', 'bot_turn', NULL, NULL, 'bot-2', $2, NULL, now())",
        uuid4(),
        ["query", "target_bot_id"],
    )
    row = await conn.fetchrow(
        "SELECT event_code, trigger, step, actor_kind, target_id, arg_keys "
        "FROM bot_audit_events WHERE id = $1",
        event_id,
    )
    assert row is not None
    assert row["event_code"] == "memory.cross_bot_read"
    assert row["trigger"] == "bot_turn" and row["step"] == "tool.execute"
    assert row["actor_kind"] == "bot_turn" and row["target_id"] == "bot-2"
    assert list(row["arg_keys"]) == ["query", "target_bot_id"]
    with pytest.raises(asyncpg.PostgresError):
        await conn.fetchval(
            "SELECT record_bot_audit_event($1, 'memory.cross_bot_read', 'bot_turn', "
            "'tool.execute', 'bot_turn', NULL, NULL, NULL, $2, NULL, now())",
            uuid4(),
            ["a value that must not be stored"],
        )


@pytest.mark.parametrize(
    "statement",
    [
        "UPDATE bot_audit_events SET step = 'changed'",
        "DELETE FROM bot_audit_events",
        "TRUNCATE bot_audit_events",
    ],
)
async def test_audit_rows_are_append_only(conn, statement):
    await conn.execute(
        "SELECT record_bot_audit_event($1, 'tool.refused', 'user', 'policy.check', "
        "'user', NULL, NULL, NULL, '{}', 'FORBIDDEN', now())",
        uuid4(),
    )
    with pytest.raises(asyncpg.PostgresError) as caught:
        await conn.execute(statement)
    assert getattr(caught.value, "sqlstate", None) == "42501"


async def test_retention_drops_whole_old_month_partitions(conn):
    old_name = await conn.fetchval(
        "SELECT format('bot_audit_events_%s', to_char("
        "date_trunc('month', now()) - interval '25 months', 'YYYY_MM'))"
    )
    kept_name = await conn.fetchval(
        "SELECT format('bot_audit_events_%s', to_char("
        "date_trunc('month', now()) - interval '23 months', 'YYYY_MM'))"
    )
    await conn.execute(
        "SELECT ensure_bot_audit_partition(date_trunc('month', now()) - interval '25 months')"
    )
    await conn.execute(
        "SELECT ensure_bot_audit_partition(date_trunc('month', now()) - interval '23 months')"
    )
    await conn.execute(
        "SELECT record_bot_audit_event($1, 'old.event', 'check', 'retention.test', "
        "'check', NULL, NULL, NULL, '{}', NULL, "
        "date_trunc('month', now()) - interval '25 months')",
        uuid4(),
    )
    dropped = await conn.fetchval("SELECT drop_expired_bot_audit_partitions(24)")
    assert dropped >= 1
    assert await conn.fetchval("SELECT to_regclass($1) IS NULL", old_name) is True
    assert await conn.fetchval("SELECT to_regclass($1) IS NOT NULL", kept_name) is True
    assert (
        await conn.fetchval("SELECT count(*) FROM bot_audit_events WHERE event_code = 'old.event'")
        == 0
    )


async def test_failed_model_call_records_status_cause_and_request_id(conn):
    user_id = uuid4()
    await conn.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'test', $2, 'audit test')",
        user_id,
        str(user_id),
    )
    store = AiUsageStore(DB(conn))
    row = ent.AiUsage(
        id=uuid4(),
        user_id=user_id,
        provider="OPENAI",
        model="m",
        managed=True,
        input_tokens=1,
        output_tokens=0,
        cost_micro_credits=10,
        status=ent.USAGE_RESERVED,
        created_at=utcnow(),
    )
    await store.create(row)
    assert await store.fail(row.id, "rate_limit", "req_123", 1) is True
    stored = await conn.fetchrow(
        "SELECT status, cost_micro_credits, error_cause, provider_request_id "
        "FROM ai_usage WHERE id = $1",
        row.id,
    )
    assert stored is not None
    assert stored["status"] == "FAILED"
    assert stored["cost_micro_credits"] == 0
    assert stored["error_cause"] == "rate_limit"
    assert stored["provider_request_id"] == "req_123"


async def test_failure_without_a_reservation_still_writes_a_row(conn):
    user_id = uuid4()
    await conn.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'test', $2, 'audit test')",
        user_id,
        str(user_id),
    )
    store = AiUsageStore(DB(conn))
    await store.record_failure(user_id, "m", "auth", "req_456")
    stored = await conn.fetchrow(
        "SELECT status, cost_micro_credits, error_cause, provider_request_id "
        "FROM ai_usage WHERE user_id = $1",
        user_id,
    )
    assert stored is not None
    assert stored["status"] == "FAILED"
    assert stored["cost_micro_credits"] == 0
    assert stored["error_cause"] == "auth"
    assert stored["provider_request_id"] == "req_456"
