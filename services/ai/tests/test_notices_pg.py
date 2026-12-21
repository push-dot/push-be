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


async def user(db, *, employer=False, email=None, deleting=False, token=None, app="push",
               marketing=None):
    user_id = uuid.uuid4()
    await db.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email, deletion_requested_at) "
        "VALUES ($1, 'test', md5(random()::text), 'u', $2, $3, CASE WHEN $4 THEN now() END)",
        user_id, employer, email, deleting)
    if marketing is not None:
        await db.execute(
            "INSERT INTO user_consents (user_id, marketing) VALUES ($1, $2)", user_id, marketing)
    if token:
        await db.execute("INSERT INTO user_devices (user_id, token, platform, app) VALUES ($1, $2, 'ios', $3)",
                         user_id, token, app)
    return user_id


def notice(user_ids):
    return dated(parse_notice({"key": f"test-{uuid.uuid4().hex[:8]}", "title": "약관이 바뀌어요",
                               "body": "{effectiveOn}부터 적용돼요", "url": "https://push.example/terms",
                               "userIds": [str(u) for u in user_ids]}), NOW)


def ad_notice(user_ids):
    return dated(parse_notice({
        "key": f"test-{uuid.uuid4().hex[:8]}",
        "kind": "ad",
        "title": "(광고) 혜택이 도착했어요",
        "body": "혜택을 확인해 보세요. 수신 거부: 설정 > 알림 > 혜택·이벤트 알림",
        "url": "https://push.example/benefits",
        "userIds": [str(u) for u in user_ids],
        "mail": {
            "subject": "(광고) 혜택이 도착했어요",
            "text": "혜택을 확인해 보세요. 수신 거부: 설정 > 알림 > 혜택·이벤트 알림",
            "html": "<p>혜택을 확인해 보세요. 수신 거부: 설정 > 알림 > 혜택·이벤트 알림</p>",
        },
    }), NOW)


async def test_claim_writes_one_notice_per_live_account_once(db):
    person = await user(db, token="ExponentPushToken[a]", app="push-bot")
    employer = await user(db, employer=True, email="hr@company.example", token="ExponentPushToken[b]")
    leaving = await user(db, employer=True, email="gone@company.example", deleting=True)
    jobs, sent = AdminJobs(db), notice([person, employer, leaving])

    assert await jobs.notice_audience(sent.user_ids) == {"personal": 1, "employer": 1, "emails": 1, "devices": 2}
    recipients, devices, emails = await jobs.claim_notice(sent, NOW)
    assert recipients == 2
    assert sorted(d["app"] for d in devices) == ["push", "push-bot"]
    assert emails == ["hr@company.example"]
    rows = await db.fetch("SELECT user_id, type, source, body, target FROM notifications WHERE user_id = ANY($1::uuid[])",
                          [person, employer, leaving])
    assert {r["user_id"] for r in rows} == {person, employer}
    assert {(r["type"], r["source"], r["body"]) for r in rows} == {("NOTICE", "push", "2027년 1월 5일부터 적용돼요")}
    assert rows[0]["target"]["effectiveOn"] == "2027-01-05"

    assert await jobs.claim_notice(sent, NOW) is None
    await jobs.finish_notice(sent.key, 2, 1, NOW)
    row = await db.fetchrow("SELECT recipients, pushed, emailed, effective_on, user_ids FROM notice_broadcasts WHERE key = $1",
                            sent.key)
    assert (row["recipients"], row["pushed"], row["emailed"], str(row["effective_on"])) == (2, 2, 1, "2027-01-05")
    assert len(row["user_ids"]) == 3


async def test_ad_reaches_only_marketing_consent_accounts(db):
    consenting = await user(
        db, email="person@example.com", token="ExponentPushToken[ad]", marketing=True)
    other = await user(
        db, employer=True, email="hr@company.example", token="ExponentPushToken[notice]",
        marketing=False)
    jobs = AdminJobs(db)
    ad = ad_notice([consenting, other])

    assert await jobs.notice_audience(ad.user_ids, "ad") == {
        "personal": 1, "employer": 0, "emails": 1, "devices": 1,
    }
    recipients, devices, emails = await jobs.claim_notice(ad, NOW)
    assert recipients == 1
    assert [d["token"] for d in devices] == ["ExponentPushToken[ad]"]
    assert emails == ["person@example.com"]
    rows = await db.fetch("SELECT user_id FROM notifications WHERE target->>'id' = $1", ad.key)
    assert {r["user_id"] for r in rows} == {consenting}

    regular = notice([consenting, other])
    assert await jobs.notice_audience(regular.user_ids) == {
        "personal": 1, "employer": 1, "emails": 1, "devices": 2,
    }
    recipients, devices, emails = await jobs.claim_notice(regular, NOW)
    assert recipients == 2
    assert sorted(d["token"] for d in devices) == [
        "ExponentPushToken[ad]", "ExponentPushToken[notice]"]
    assert emails == ["hr@company.example"]
    rows = await db.fetch("SELECT user_id FROM notifications WHERE target->>'id' = $1", regular.key)
    assert {r["user_id"] for r in rows} == {consenting, other}
