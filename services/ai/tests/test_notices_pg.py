"""The notice broadcast SQL on a migrated Postgres (CI job test-db sets BILLING_PG_URL). Each test rolls back."""

import os
import uuid
from datetime import UTC, datetime

import pytest

from app.queue.admin import AdminJobs
from app.queue.notices import dated, parse_notice

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")

NOW = datetime(2026, 12, 6, 3, 0, tzinfo=UTC)


@pytest.fixture
async def db():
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


async def user(db, *, employer=False, email=None, contact=None, deleting=False, token=None, app="push"):
    user_id = uuid.uuid4()
    await db.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email, contact_email, deletion_requested_at) "
        "VALUES ($1, 'test', md5(random()::text), 'u', $2, $3, $4, CASE WHEN $5 THEN now() END)",
        user_id, employer, email, contact, deleting)
    if token:
        await db.execute("INSERT INTO user_devices (user_id, token, platform, app) VALUES ($1, $2, 'ios', $3)",
                         user_id, token, app)
    return user_id


def notice(user_ids):
    return dated(parse_notice({"key": f"test-{uuid.uuid4().hex[:8]}", "title": "약관이 바뀌어요",
                               "body": "{effectiveOn}부터 적용돼요", "url": "https://push.example/terms",
                               "userIds": [str(u) for u in user_ids]}), NOW)


async def test_claim_writes_one_notice_per_live_account_once(db):
    person = await user(db, contact="Person@mail.example.kr", token="ExponentPushToken[a]", app="push-bot")
    employer = await user(db, employer=True, email="hr@company.kr", token="ExponentPushToken[b]")
    leaving = await user(db, employer=True, email="gone@company.kr", deleting=True)
    # A phone number only, and an address in a reserved test domain: the in-app notice, no mail.
    phone, reserved = await user(db), await user(db, email="review@example.com")
    everyone = [person, employer, leaving, phone, reserved]
    jobs, sent = AdminJobs(db), notice(everyone)

    assert await jobs.notice_audience(sent.user_ids) == {"personal": 3, "employer": 1, "emails": 2, "devices": 2}
    recipients, devices, emails = await jobs.claim_notice(sent, NOW)
    assert recipients == 4
    assert sorted(d["app"] for d in devices) == ["push", "push-bot"]
    assert emails == ["hr@company.kr", "person@mail.example.kr"]
    rows = await db.fetch("SELECT user_id, type, source, body, target FROM notifications WHERE user_id = ANY($1::uuid[])",
                          everyone)
    assert {r["user_id"] for r in rows} == {person, employer, phone, reserved}
    assert {(r["type"], r["source"], r["body"]) for r in rows} == {("NOTICE", "push", "2027년 1월 5일부터 적용돼요")}
    assert rows[0]["target"]["effectiveOn"] == "2027-01-05"

    assert await jobs.claim_notice(sent, NOW) is None
    await jobs.finish_notice(sent.key, 1, {"DeviceNotRegistered": 1}, 2, NOW)
    row = await db.fetchrow("SELECT recipients, pushed, push_refused, emailed, effective_on, user_ids FROM notice_broadcasts WHERE key = $1",
                            sent.key)
    assert (row["recipients"], row["pushed"], row["push_refused"], row["emailed"], str(row["effective_on"])) == (
        4, 1, {"DeviceNotRegistered": 1}, 2, "2027-01-05")
    assert len(row["user_ids"]) == 5
