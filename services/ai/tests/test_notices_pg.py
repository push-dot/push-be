"""The notice broadcast SQL on a migrated Postgres (CI job test-db sets BILLING_PG_URL). Each test rolls back."""

import asyncio
import logging
import os
import uuid
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from app.queue.admin import AdminJobs
from app.queue.dispatcher import Dispatcher, kick_app
from app.queue.notices import broadcast, dated, parse_notice, send_due_notices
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
               marketing=None, locale="ko", phone=None, country=None, created_at=None):
    user_id = uuid.uuid4()
    await db.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email, contact_email, "
        "deletion_requested_at, locale, phone, country, created_at) "
        "VALUES ($1, 'test', md5(random()::text), 'u', $2, $3, $4, CASE WHEN $5 THEN now() END, $6, $7, $8, "
        "coalesce($9, now()))",
        user_id, employer, email, contact, deleting, locale, phone, country, created_at)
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

    assert await jobs.notice_audience(sent.user_ids) == {
        "personal": 3, "employer": 1, "english": 0, "emails": 2, "devices": 2}
    sends, recipients = await jobs.claim_notice(sent, NOW)
    assert len(sends) == 1
    _, devices, emails = sends[0]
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
        "personal": 1, "employer": 0, "english": 0, "emails": 1, "devices": 1,
    }
    sends, recipients = await jobs.claim_notice(ad, NOW)
    assert len(sends) == 1
    _, devices, emails = sends[0]
    assert recipients == 1
    assert [d["token"] for d in devices] == ["ExponentPushToken[ad]"]
    assert emails == ["person@example.com"]
    rows = await db.fetch("SELECT user_id FROM notifications WHERE target->>'id' = $1", ad.key)
    assert {r["user_id"] for r in rows} == {consenting}

    regular = notice([consenting, other])
    assert await jobs.notice_audience(regular.user_ids) == {
        "personal": 1, "employer": 1, "english": 0, "emails": 1, "devices": 2,
    }
    sends, recipients = await jobs.claim_notice(regular, NOW)
    assert len(sends) == 1
    _, devices, emails = sends[0]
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


EN_COPY = {
    "title": "Terms on {effectiveOn}",
    "body": "From {effectiveOn}.",
    "url": "https://push.example/en",
    "mail": {"subject": "Terms {effectiveOn}", "text": "Hello {effectiveOn}", "html": "<p>{effectiveOn}</p>"},
}


def bilingual(user_ids):
    raw = {
        "key": f"test-{uuid.uuid4().hex[:8]}",
        "title": "약관이 바뀌어요",
        "body": "{effectiveOn}부터 적용돼요",
        "url": "https://push.example/ko",
        "userIds": [str(user_id) for user_id in user_ids],
        "mail": {"subject": "{effectiveOn} 안내", "text": "{effectiveOn}부터", "html": "<p>{effectiveOn}</p>"},
        "en": EN_COPY,
    }
    return dated(parse_notice(raw), NOW)


async def test_english_accounts_get_the_english_copy(db):
    korean = await user(db, locale="ko", email="ko@company.kr", token="ExponentPushToken[ko]")
    english = await user(db, locale="en-US", email="en@company.kr", token="ExponentPushToken[en]")
    sent = bilingual([korean, english])
    pushes, mails = [], []

    async def push(messages, refused):
        pushes.extend(messages)
        return len(messages)

    async def mail(key, emails, notice_mail):
        mails.append((key, emails, notice_mail.subject))
        return len(emails)

    result = await broadcast_notice(sent, db, push, mail)
    assert (result["recipients"], result["devices"], result["emails"]) == (2, 2, 2)
    rows = await db.fetch(
        "SELECT user_id, title, body, target FROM notifications WHERE target->>'id' = $1", sent.key)
    by_user = {row["user_id"]: row for row in rows}
    assert (by_user[korean]["title"], by_user[korean]["body"], by_user[korean]["target"]["url"]) == (
        "약관이 바뀌어요", "2027년 1월 5일부터 적용돼요", "https://push.example/ko")
    assert (by_user[english]["title"], by_user[english]["body"], by_user[english]["target"]["url"]) == (
        "Terms on January 5, 2027", "From January 5, 2027.", "https://push.example/en")
    by_token = {message["to"]: message["data"]["url"] for message in pushes}
    assert by_token == {
        "ExponentPushToken[ko]": "https://push.example/ko",
        "ExponentPushToken[en]": "https://push.example/en",
    }
    assert mails == [
        (sent.key, ["ko@company.kr"], "2027년 1월 5일 안내"),
        (f"{sent.key}-en", ["en@company.kr"], "Terms January 5, 2027"),
    ]
    stored = await db.fetchrow("SELECT title, body FROM notice_broadcasts WHERE key = $1", sent.key)
    assert (stored["title"], stored["body"]) == ("약관이 바뀌어요", "2027년 1월 5일부터 적용돼요")


async def test_an_address_in_both_groups_is_mailed_only_in_korean(db):
    korean = await user(db, locale="ko", email="Same@company.kr")
    english = await user(db, locale="en", contact="same@company.kr")
    sent = bilingual([korean, english])
    mails = []

    async def mail(key, emails, notice_mail):
        mails.append((key, emails))
        return len(emails)

    await broadcast_notice(sent, db, None, mail)
    assert mails == [(sent.key, ["same@company.kr"]), (f"{sent.key}-en", [])]


def _notice_body(key, user_ids, en=None):
    raw = {
        "key": key,
        "title": "약관이 바뀌어요",
        "body": "적용돼요",
        "url": "https://push.example/terms",
        "userIds": [str(user_id) for user_id in user_ids],
    }
    if en is not None:
        raw["en"] = en
    return raw


async def test_send_schedule_and_patch_refuse_a_notice_without_english(db):
    korean = await user(db, locale="ko")
    english = await user(db, locale="en")
    transport = httpx.ASGITransport(app=kick_app(dispatcher_for(db)))
    message = "en: is required, 1 receiving accounts use English"
    later = (NOW + timedelta(hours=1)).isoformat()
    async with httpx.AsyncClient(transport=transport, base_url="http://dispatch") as http:
        sent = await http.post("/admin/notices", headers=AUTH, json=_notice_body(
            f"test-{uuid.uuid4().hex[:8]}", [korean, english]))
        assert sent.status_code == 400 and sent.json()["error"]["message"] == message
        scheduled_res = await http.post("/admin/notices", headers=AUTH, json={
            **_notice_body(f"test-{uuid.uuid4().hex[:8]}", [korean, english]), "publishAt": later})
        assert scheduled_res.status_code == 400 and scheduled_res.json()["error"]["message"] == message
        dry = await http.post("/admin/notices", headers=AUTH, json={
            **_notice_body(f"test-{uuid.uuid4().hex[:8]}", [korean, english]), "dryRun": True})
        assert dry.status_code == 200
        assert dry.json()["data"]["english"] == 1 and dry.json()["data"]["en"] is None
        only_korean = await http.post("/admin/notices", headers=AUTH, json=_notice_body(
            f"test-{uuid.uuid4().hex[:8]}", [korean]))
        assert only_korean.status_code == 201
        key = f"test-{uuid.uuid4().hex[:8]}"
        both = await http.post("/admin/notices", headers=AUTH, json={
            **_notice_body(key, [korean, english], {"title": "Terms", "body": "From then."}),
            "publishAt": later})
        assert both.status_code == 202
        cleared = await http.patch(f"/admin/notices/{key}", headers=AUTH, json={"revision": 1, "en": None})
        assert cleared.status_code == 400 and cleared.json()["error"]["message"] == message
    payload = await db.fetchval("SELECT payload FROM notice_broadcasts WHERE key = $1", key)
    assert payload["en"]["title"] == "Terms"
    assert payload["userIds"] == [str(korean), str(english)]


async def test_a_due_notice_without_english_is_sent_in_korean(db, caplog):
    person = await user(db, token="ExponentPushToken[due-en]")
    parsed, notice = scheduled([person], NOW + timedelta(hours=2))
    jobs = NoticeDb(db)
    assert await jobs.schedule_notice(parsed, notice, NOW) == 1
    await db.execute("UPDATE users SET locale = 'en' WHERE id = $1", person)
    await db.execute(
        "UPDATE notice_broadcasts SET publish_at = $2 WHERE key = $1",
        parsed.key, NOW - timedelta(minutes=1))
    with caplog.at_level(logging.WARNING, logger="app.queue.notices"):
        sent = await send_due_notices(jobs, NOW, None, None)
    assert len(sent) == 1
    row = await db.fetchrow(
        "SELECT title, body FROM notifications WHERE user_id = $1 AND target->>'id' = $2",
        person, parsed.key)
    assert (row["title"], row["body"]) == ("약관이 바뀌어요", "2027년 1월 5일부터 적용돼요")
    warnings = [record for record in caplog.records if record.name == "app.queue.notices"]
    assert len(warnings) == 1 and warnings[0].getMessage() == f"notice {parsed.key} has no English text, sent in Korean; accounts that use English: 1"
    assert str(person) not in warnings[0].getMessage()


async def test_signup_stats_counts_new_accounts_without_a_phone(db):
    yesterday = datetime(2026, 12, 5, 3, 0, tzinfo=UTC)
    await user(db, country="US", created_at=yesterday)
    await user(db, country="JP", created_at=yesterday)
    await user(db, country="US", phone="8210" + uuid.uuid4().hex[:8], created_at=yesterday)
    await user(db, country="KR", created_at=yesterday)
    rows = await AdminJobs(db).signup_stats(NOW)
    assert [row["day"] for row in rows] == [
        "2026-12-06", "2026-12-05", "2026-12-04", "2026-12-03",
        "2026-12-02", "2026-12-01", "2026-11-30"]
    assert rows[1] == {"day": "2026-12-05", "withoutPhone": 2}
    assert all(set(row) == {"day", "withoutPhone"} for row in rows)
    assert all(row["withoutPhone"] == 0 for row in rows if row["day"] != "2026-12-05")
    transport = httpx.ASGITransport(app=kick_app(dispatcher_for(db)))
    async with httpx.AsyncClient(transport=transport, base_url="http://dispatch") as http:
        stats = await http.get("/admin/queue/stats", headers=AUTH)
    assert stats.status_code == 200 and stats.json()["data"]["signups"] == rows


async def broadcast_notice(notice, db, push, mail):
    return await broadcast(AdminJobs(db), notice, NOW, push, mail)
