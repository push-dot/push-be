"""The notice broadcast SQL on a migrated Postgres (CI job test-db sets BILLING_PG_URL). Each test rolls back."""

import asyncio
import os
import uuid
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from app.queue.admin import AdminJobs
from app.queue.dispatcher import Dispatcher, kick_app
from app.queue.notices import dated, parse_notice, send_due_notices
from app.queue.pg_jobs import PgJobs
from app.queue.streams import StreamQueue
from tests.queue_redis import GroupCheckedRedis as FakeRedis

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")

NOW = datetime(2026, 12, 6, 3, 0, tzinfo=UTC)
AUTH = {"authorization": "Bearer admin-secret"}


class NoticeDb(PgJobs):
    async def close(self):
        pass


def dispatcher_for(conn, now=NOW):
    async def open_db():
        return NoticeDb(conn)

    return Dispatcher(StreamQueue(FakeRedis(decode_responses=True)), open_db, "kick",
                      admin_token="admin-secret", now=lambda: now)


def scheduled(user_ids, publish_at, key=None):
    raw = {
        "key": key or f"test-{uuid.uuid4().hex[:8]}",
        "title": "약관이 바뀌어요",
        "body": "{effectiveOn}부터 적용돼요",
        "url": "https://push.example/terms",
        "userIds": [str(user_id) for user_id in user_ids],
        "publishAt": publish_at.isoformat(),
    }
    parsed = parse_notice(raw, publish_at - timedelta(days=1))
    return parsed, dated(parsed, publish_at - timedelta(days=1))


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


async def user(db, *, employer=False, email=None, contact=None, deleting=False, token=None, app="push",
               marketing=None):
    user_id = uuid.uuid4()
    await db.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email, contact_email, deletion_requested_at) "
        "VALUES ($1, 'test', md5(random()::text), 'u', $2, $3, $4, CASE WHEN $5 THEN now() END)",
        user_id, employer, email, contact, deleting)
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


async def test_ad_reaches_only_marketing_consent_accounts(db):
    consenting = await user(
        db, email="person@example.com", token="ExponentPushToken[ad]", marketing=True)
    other = await user(
        db, employer=True, email="hr@company.kr", token="ExponentPushToken[notice]",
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
    assert emails == ["hr@company.kr"]
    rows = await db.fetch("SELECT user_id FROM notifications WHERE target->>'id' = $1", regular.key)
    assert {r["user_id"] for r in rows} == {consenting, other}


async def test_scheduled_notice_writes_nothing_until_the_tick_sends_it_once(db):
    person = await user(db, token="ExponentPushToken[sched]")
    parsed, notice = scheduled([person], NOW - timedelta(minutes=1))
    jobs = NoticeDb(db)
    assert await jobs.schedule_notice(parsed, notice, NOW) == 1
    assert await db.fetchval(
        "SELECT count(*) FROM notifications WHERE target->>'id' = $1", parsed.key) == 0

    box = dispatcher_for(db)
    await box.tick(NOW)
    assert await db.fetchval(
        "SELECT count(*) FROM notifications WHERE target->>'id' = $1", parsed.key) == 1
    await box.tick(NOW + timedelta(hours=1))
    assert await db.fetchval(
        "SELECT count(*) FROM notifications WHERE target->>'id' = $1", parsed.key) == 1
    row = await db.fetchrow(
        "SELECT finished_at, revision FROM notice_broadcasts WHERE key = $1", parsed.key)
    assert row["finished_at"] == NOW
    assert row["revision"] == 1
    audit = await db.fetch(
        "SELECT operator, detail FROM admin_access_log WHERE detail->>'key' = $1", parsed.key)
    assert [(r["operator"], r["detail"]["action"]) for r in audit] == [
        ("dispatcher", "scheduled_send")]


async def test_two_dispatchers_send_the_same_due_notice_once(db):
    from app.db import _init_conn

    setup = await asyncpg.connect(URL)
    one = await asyncpg.connect(URL)
    two = await asyncpg.connect(URL)
    for conn in (setup, one, two):
        await _init_conn(conn)
    person = await user(setup)
    parsed, notice = scheduled([person], NOW - timedelta(minutes=1))
    try:
        assert await NoticeDb(setup).schedule_notice(parsed, notice, NOW) == 1
        await asyncio.gather(
            dispatcher_for(one).tick(NOW),
            dispatcher_for(two).tick(NOW),
        )
        assert await setup.fetchval(
            "SELECT count(*) FROM notifications WHERE target->>'id' = $1", parsed.key) == 1
        assert await setup.fetchval(
            "SELECT count(*) FROM admin_access_log WHERE detail->>'key' = $1 "
            "AND detail->>'action' = 'scheduled_send'", parsed.key) == 1
    finally:
        await setup.execute("DELETE FROM notifications WHERE target->>'id' = $1", parsed.key)
        await setup.execute("DELETE FROM admin_access_log WHERE detail->>'key' = $1", parsed.key)
        await setup.execute("DELETE FROM notice_broadcasts WHERE key = $1", parsed.key)
        await setup.execute("DELETE FROM user_devices WHERE user_id = $1", person)
        await setup.execute("DELETE FROM users WHERE id = $1", person)
        await one.close()
        await two.close()
        await setup.close()


async def test_a_withdrawn_scheduled_notice_is_never_sent(db):
    person = await user(db, token="ExponentPushToken[withdrawn]")
    parsed, notice = scheduled([person], NOW - timedelta(minutes=1))
    jobs = NoticeDb(db)
    await jobs.schedule_notice(parsed, notice, NOW)
    first = await jobs.withdraw_notice(parsed.key, NOW)
    assert first["withdrawn_at"] == NOW
    again = await jobs.withdraw_notice(parsed.key, NOW + timedelta(minutes=1))
    assert again["withdrawn_at"] == NOW
    assert await send_due_notices(jobs, NOW, None, None) == []
    assert await db.fetchval(
        "SELECT count(*) FROM notifications WHERE target->>'id' = $1", parsed.key) == 0
    assert await db.fetchval(
        "SELECT finished_at FROM notice_broadcasts WHERE key = $1", parsed.key) is None


async def test_patch_checks_the_revision_and_refuses_a_sent_notice(db):
    person = await user(db, token="ExponentPushToken[patch]")
    parsed, notice = scheduled([person], NOW + timedelta(hours=2))
    jobs = NoticeDb(db)
    await jobs.schedule_notice(parsed, notice, NOW)
    transport = httpx.ASGITransport(app=kick_app(dispatcher_for(db)))
    async with httpx.AsyncClient(transport=transport, base_url="http://dispatch") as http:
        stale = await http.patch(f"/admin/notices/{parsed.key}", headers=AUTH,
                                json={"revision": 9, "title": "새 제목"})
        assert stale.status_code == 409 and stale.json()["detail"] == "REVISION_CONFLICT"
        patched = await http.patch(f"/admin/notices/{parsed.key}", headers=AUTH,
                                   json={"revision": 1, "title": "새 제목"})
        assert patched.status_code == 200
        assert patched.json()["data"]["revision"] == 2
        await send_due_notices(jobs, NOW + timedelta(hours=3), None, None)
        sent = await http.patch(f"/admin/notices/{parsed.key}", headers=AUTH,
                                json={"revision": 2, "title": "또"})
        assert sent.status_code == 409 and sent.json()["detail"] == "ALREADY_SENT"
    actions = await db.fetch(
        "SELECT detail FROM admin_access_log WHERE detail->>'key' = $1 ORDER BY id", parsed.key)
    assert [r["detail"]["action"] for r in actions] == ["patch", "scheduled_send"]
    assert [r["detail"]["revision"] for r in actions] == [2, 2]


async def test_notice_routes_audit_every_change(db):
    person = await user(db, token="ExponentPushToken[audit]")
    transport = httpx.ASGITransport(app=kick_app(dispatcher_for(db)))
    key = f"test-{uuid.uuid4().hex[:8]}"
    immediate_key = f"test-{uuid.uuid4().hex[:8]}"
    async with httpx.AsyncClient(transport=transport, base_url="http://dispatch") as http:
        raw = {
            "key": key,
            "title": "약관이 바뀌어요",
            "body": "{effectiveOn}부터 적용돼요",
            "url": "https://push.example/terms",
            "userIds": [str(person)],
            "publishAt": (NOW + timedelta(hours=1)).isoformat(),
        }
        assert (await http.post("/admin/notices", headers=AUTH, json=raw)).status_code == 202
        patched = await http.patch(f"/admin/notices/{key}", headers=AUTH,
                                   json={"revision": 1, "title": "새 제목"})
        assert patched.status_code == 200
        withdrawn = await http.post(f"/admin/notices/{key}/withdraw", headers=AUTH)
        assert withdrawn.status_code == 200
        immediate = {name: value for name, value in raw.items() if name != "publishAt"}
        immediate["key"] = immediate_key
        assert (await http.post("/admin/notices", headers=AUTH, json=immediate)).status_code == 201
    rows = await db.fetch(
        "SELECT detail FROM admin_access_log WHERE detail->>'key' = $1 ORDER BY id", key)
    assert [r["detail"]["action"] for r in rows] == ["schedule", "patch", "withdraw"]
    assert [r["detail"]["revision"] for r in rows] == [1, 2, 2]
    sent_rows = await db.fetch(
        "SELECT detail FROM admin_access_log WHERE detail->>'key' = $1", immediate_key)
    assert [r["detail"]["action"] for r in sent_rows] == ["send"]
    assert sent_rows[0]["detail"]["revision"] == 1
