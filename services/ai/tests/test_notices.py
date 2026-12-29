from datetime import UTC, date, datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from app.queue.dispatcher import Dispatcher, kick_app
from app.queue.notices import (
    SEOUL,
    NoticeError,
    NoticeMail,
    broadcast,
    dated,
    edited_notice,
    effective_on,
    in_quiet_hours,
    notice_from_row,
    notice_payload,
    parse_notice,
    preview,
    resend_batch,
)
from app.queue.streams import StreamQueue
from tests.queue_redis import GroupCheckedRedis as FakeRedis

NOW = datetime(2026, 12, 6, 16, 30, tzinfo=UTC)
QUIET_NOW = datetime(2026, 12, 6, 13, 0, tzinfo=UTC)
AUTH = {"authorization": "Bearer admin-secret"}
BODY = {
    "key": "terms-1.1",
    "title": "약관이 바뀌어요",
    "body": "{effectiveOn}부터 바뀐 약관이 적용돼요.",
    "url": "https://push.example/terms",
    "mail": {"subject": "{effectiveOn} 약관 변경 안내", "text": "{effectiveOn}부터", "html": "<p>{effectiveOn}부터</p>"},
}
AD_BODY = {
    **BODY,
    "key": "benefit-1",
    "kind": "ad",
    "title": "(광고) 혜택이 도착했어요",
    "body": "혜택을 확인해 보세요. 수신 거부: 설정 > 알림 > 혜택·이벤트 알림",
    "mail": {
        "subject": "(광고) 혜택이 도착했어요",
        "text": "혜택을 확인해 보세요. 수신 거부: 설정 > 알림 > 혜택·이벤트 알림",
        "html": "<p>혜택을 확인해 보세요. 수신 거부: 설정 > 알림 > 혜택·이벤트 알림</p>",
    },
}


class FakeNoticeDb:
    def __init__(self, sent=False, english=0):
        self.sent = sent
        self.english = english
        self.claimed = []
        self.finished = []
        self.audiences = []

    async def close(self):
        pass

    async def notice_audience(self, user_ids, kind="notice"):
        self.audiences.append(kind)
        return {"personal": 2, "employer": 1, "emails": 1, "devices": 3, "english": self.english}

    async def claim_notice(self, notice, now):
        if self.sent:
            return None
        self.claimed.append(notice)
        devices = [{"token": f"ExponentPushToken[{i}]", "app": "push" if i else "push-bot"} for i in range(150)]
        if notice.en is None:
            return [(notice, devices, ["hr@company.example"])], 3
        english = notice.in_english()
        return [(notice, devices[:100], ["hr@company.example"]),
                (english, devices[100:], ["en@company.example"])], 3

    async def finish_notice(self, key, pushed, refused, emailed, now):
        self.finished.append((key, pushed, refused, emailed))


def test_effective_day_is_the_seoul_send_day_plus_30():
    assert effective_on(NOW) == date(2027, 1, 6)
    assert effective_on(datetime(2026, 12, 6, 14, 59, tzinfo=UTC)) == date(2027, 1, 5)


def test_publish_at_must_be_in_the_future_and_at_most_60_days_ahead():
    with pytest.raises(NoticeError) as past:
        parse_notice({**BODY, "publishAt": "2026-12-06T16:29:59Z"}, NOW)
    assert past.value.field == "publishAt"
    with pytest.raises(NoticeError) as far:
        parse_notice({**BODY, "publishAt": "2027-02-05T00:00:00Z"}, NOW)
    assert far.value.field == "publishAt"
    assert parse_notice({**BODY, "publishAt": "2027-02-04T16:30:00Z"}, NOW).publish_at == datetime(
        2027, 2, 4, 16, 30, tzinfo=UTC)


def test_effective_day_is_the_publish_day_plus_30_not_the_send_day():
    notice = dated(parse_notice({**BODY, "publishAt": "2026-12-20T00:00:00Z"}, NOW), NOW)
    assert notice.effective_on == date(2027, 1, 19)
    assert notice.target["effectiveOn"] == "2027-01-19"
    assert notice.body == "2027년 1월 19일부터 바뀐 약관이 적용돼요."


def test_dated_fills_every_effective_on_placeholder():
    notice = dated(parse_notice(BODY), NOW)
    assert notice.body == "2027년 1월 6일부터 바뀐 약관이 적용돼요."
    assert notice.mail == NoticeMail("2027년 1월 6일 약관 변경 안내", "2027년 1월 6일부터", "<p>2027년 1월 6일부터</p>")
    assert notice.target == {"kind": "notice", "id": "terms-1.1", "url": "https://push.example/terms",
                             "effectiveOn": "2027-01-06"}


@pytest.mark.parametrize(("change", "field"), [
    ({"key": "Terms 1.1"}, "key"),
    ({"title": " "}, "title"),
    ({"url": "http://push.example/terms"}, "url"),
    ({"userIds": []}, "userIds"),
    ({"userIds": ["nope"]}, "userIds"),
    ({"mail": {"subject": "s", "text": "t"}}, "html"),
    ({"dryRun": "yes"}, "dryRun"),
])
def test_parse_rejects_each_bad_field(change, field):
    with pytest.raises(NoticeError) as err:
        parse_notice({**BODY, **change})
    assert err.value.field == field


def test_kind_defaults_to_notice():
    assert parse_notice(BODY).kind == "notice"


@pytest.mark.parametrize(("change", "field"), [
    ({"title": "혜택이 도착했어요"}, "title"),
    ({"mail": {**AD_BODY["mail"], "subject": "혜택이 도착했어요"}}, "subject"),
    ({"body": "혜택을 확인해 보세요"}, "body"),
    ({"mail": {**AD_BODY["mail"], "text": "혜택을 확인해 보세요"}}, "text"),
    ({"mail": {**AD_BODY["mail"], "html": "<p>혜택을 확인해 보세요</p>"}}, "html"),
])
def test_ad_requires_the_ad_label_and_opt_out_path(change, field):
    with pytest.raises(NoticeError) as err:
        parse_notice({**AD_BODY, **change})
    assert err.value.field == field


@pytest.mark.parametrize(("now", "quiet"), [
    (datetime(2026, 12, 6, 21, 0, tzinfo=SEOUL), True),
    (datetime(2026, 12, 7, 7, 59, tzinfo=SEOUL), True),
    (datetime(2026, 12, 7, 8, 0, tzinfo=SEOUL), False),
    (datetime(2026, 12, 6, 20, 59, tzinfo=SEOUL), False),
])
def test_quiet_hours_are_21_to_08_kst(now, quiet):
    assert in_quiet_hours(now) is quiet


async def test_broadcast_pushes_in_batches_of_100_and_mails_the_addresses():
    db = FakeNoticeDb()
    batches, mails = [], []

    async def push(messages, refused):
        batches.append(messages)
        refused["DeviceNotRegistered"] += 1
        return len(messages) - 1

    async def mail(key, emails, notice_mail):
        mails.append((key, emails, notice_mail.subject))
        return len(emails)

    sent = await broadcast(db, dated(parse_notice(BODY), NOW), NOW, push, mail)
    assert sent == {"key": "terms-1.1", "effectiveOn": "2027-01-06", "recipients": 3, "devices": 150,
                    "pushed": 148, "pushRefused": {"DeviceNotRegistered": 2}, "emails": 1, "emailed": 1}
    assert [len(batch) for batch in batches] == [100, 50]
    assert batches[0][0]["data"]["navigate"] == "/notification/notice/terms-1.1"
    assert "navigate" not in batches[0][1]["data"]
    assert mails == [("terms-1.1", ["hr@company.example"], "2027년 1월 6일 약관 변경 안내")]
    assert db.finished == [("terms-1.1", 148, {"DeviceNotRegistered": 2}, 1)]


async def test_broadcast_sends_nothing_for_a_key_sent_before():
    db = FakeNoticeDb(sent=True)
    assert await broadcast(db, dated(parse_notice(BODY), NOW), NOW, None, None) is None
    assert db.finished == []


async def test_resend_batch_counts_accepted_batches_and_keys_each_one():
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200 if len(seen) == 1 else 500, json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        send = resend_batch(client, "re_key", "Push <noreply@push.example>")
        emails = [f"u{i}@company.example" for i in range(150)]
        assert await send("terms-1.1", emails, NoticeMail("s", "t", "<p>t</p>")) == 100
    assert [r.headers["idempotency-key"] for r in seen] == ["notice-terms-1.1-0", "notice-terms-1.1-100"]
    assert seen[0].headers["authorization"] == "Bearer re_key"


def client(db, mail=None, now=NOW):
    async def open_db():
        return db

    dispatcher = Dispatcher(StreamQueue(FakeRedis(decode_responses=True)), open_db, "kick",
                            admin_token="admin-secret", now=lambda: now, mail=mail)
    return TestClient(kick_app(dispatcher))


async def fake_mail(key, emails, notice_mail):
    return len(emails)


def test_notice_route_needs_the_admin_token():
    assert client(FakeNoticeDb()).post("/admin/notices", json=BODY).status_code == 401


def test_notice_route_dry_run_previews_without_sending():
    db = FakeNoticeDb()
    res = client(db, fake_mail).post("/admin/notices", headers=AUTH, json={**BODY, "dryRun": True})
    assert res.status_code == 200
    data = res.json()["data"]
    assert (data["effectiveOn"], data["body"], data["personal"], data["devices"]) == (
        "2027-01-06", "2027년 1월 6일부터 바뀐 약관이 적용돼요.", 2, 3)
    assert data["kind"] == "notice"
    assert db.claimed == []
    assert db.audiences == ["notice"]


def test_bad_kind_is_a_400():
    res = client(FakeNoticeDb(), fake_mail).post(
        "/admin/notices", headers=AUTH, json={**BODY, "kind": "promo"})
    assert res.status_code == 400
    assert res.json()["error"]["field"] == "kind"


def test_ad_route_blocks_quiet_hours_but_allows_a_dry_run():
    db = FakeNoticeDb()
    http = client(db, fake_mail, now=QUIET_NOW)
    res = http.post("/admin/notices", headers=AUTH, json={**AD_BODY, "dryRun": False})
    assert res.status_code == 422
    assert res.json() == {"error": {
        "code": "QUIET_HOURS",
        "message": "ads cannot be sent between 21:00 and 08:00 KST",
    }}
    assert db.claimed == []

    dry = http.post("/admin/notices", headers=AUTH, json={**AD_BODY, "dryRun": True})
    assert dry.status_code == 200
    assert dry.json()["data"]["kind"] == "ad"
    assert db.audiences == ["ad"]
    assert db.claimed == []


def test_notice_route_sends_once_then_answers_409():
    db = FakeNoticeDb()
    http = client(db, fake_mail)
    user = str(uuid4())
    first = http.post("/admin/notices", headers=AUTH, json={**BODY, "userIds": [user]})
    assert first.status_code == 201 and first.json()["data"]["emailed"] == 1
    assert [str(u) for u in db.claimed[0].user_ids] == [user]
    db.sent = True
    assert http.post("/admin/notices", headers=AUTH, json=BODY).status_code == 409


def test_notice_route_rejects_bad_input_and_mail_without_resend():
    res = client(FakeNoticeDb(), fake_mail).post("/admin/notices", headers=AUTH, json={**BODY, "key": "BAD"})
    assert res.status_code == 400 and res.json()["error"]["field"] == "key"
    assert client(FakeNoticeDb()).post("/admin/notices", headers=AUTH, json=BODY).status_code == 503


def test_the_terms_notice_draft_parses_and_names_its_effective_day():
    import json
    from pathlib import Path

    raw = json.loads((Path(__file__).parents[3] / "infra/vps/notices/terms-1.1.json").read_text())
    notice = dated(parse_notice(raw), NOW)
    assert notice.dry_run
    assert notice.title == "약관과 개인정보 처리방침이 2027년 1월 6일에 바뀌어요"
    assert notice.mail is not None and "{effectiveOn}" not in notice.mail.text + notice.mail.html


async def test_an_in_app_only_notice_pushes_no_device_now_or_when_it_was_scheduled():
    pushed = []

    async def push(messages):
        pushed.append(messages)
        return len(messages)

    raw = {**BODY, "push": False}
    del raw["mail"]
    notice = dated(parse_notice(raw), NOW)
    sent = await broadcast(FakeNoticeDb(), notice, NOW, push, None)
    assert (sent["recipients"], sent["pushed"], sent["emailed"], pushed) == (3, 0, 0, [])
    assert notice_from_row({"payload": notice_payload(notice)}).push is False
    with pytest.raises(NoticeError):
        parse_notice({**BODY, "push": "no"})


EN = {
    "title": "On {effectiveOn}",
    "body": "From {effectiveOn}",
    "mail": {"subject": "{effectiveOn}", "text": "t {effectiveOn}", "html": "<p>{effectiveOn}</p>"},
}


def test_dated_fills_the_english_copy_as_month_day_year():
    when = datetime(2026, 12, 21, 0, 0, tzinfo=UTC)
    notice = dated(parse_notice({**BODY, "en": EN}), when)
    assert notice.effective_on == date(2027, 1, 20)
    assert notice.en is not None and notice.en.title == "On January 20, 2027"
    assert notice.en.body == "From January 20, 2027"
    assert notice.en.url == BODY["url"]
    assert notice.en.mail is not None and notice.en.mail.subject == "January 20, 2027"
    assert notice.body.startswith("2027년 1월 20일")
    shown = preview(notice, {"english": 1})
    assert shown["en"]["title"] == "On January 20, 2027"
    assert shown["en"]["mail"]["text"] == "t January 20, 2027"
    assert shown["english"] == 1
    assert notice.in_english().en is None
    assert notice.in_english().target["url"] == BODY["url"]
    own = dated(parse_notice({**BODY, "en": {**EN, "url": "https://push.example/en"}}), when)
    assert own.in_english().target["url"] == "https://push.example/en"
    stored = notice_payload(parse_notice({**BODY, "en": EN}))
    assert notice_from_row({"payload": stored}).en is not None
    assert notice_from_row({"payload": {key: value for key, value in stored.items() if key != "en"}}).en is None
    assert notice_from_row({"payload": {**stored, "en": None}}).en is None
    parsed, filled = edited_notice(
        {"key": "terms-1.1", "payload": notice_payload(parse_notice({**BODY, "publishAt": "2026-12-20T00:00:00Z"}, NOW))},
        {"en": None}, NOW)
    assert parsed.en is None and filled.en is None


@pytest.mark.parametrize(("en", "field"), [
    ("nope", "en"),
    ({"title": " ", "body": "Body", "mail": EN["mail"]}, "en.title"),
    ({"title": "T", "body": " ", "mail": EN["mail"]}, "en.body"),
    ({"title": "T", "body": "B", "url": "http://push.example", "mail": EN["mail"]}, "en.url"),
    ({"title": "T", "body": "B"}, "en.mail"),
    ({"title": "T", "body": "B", "mail": {"subject": "s"}}, "en.mail"),
])
def test_parse_rejects_each_bad_english_field(en, field):
    with pytest.raises(NoticeError) as err:
        parse_notice({**BODY, "en": en})
    assert err.value.field == field


def test_english_mail_is_refused_when_the_notice_has_none_and_an_ad_has_no_english_text():
    raw = {key: value for key, value in BODY.items() if key != "mail"}
    raw["en"] = {"title": "T", "body": "B", "mail": EN["mail"]}
    with pytest.raises(NoticeError) as err:
        parse_notice(raw)
    assert err.value.field == "en.mail"
    with pytest.raises(NoticeError) as ad:
        parse_notice({**AD_BODY, "en": {"title": "T", "body": "B"}})
    assert ad.value.field == "en" and str(ad.value) == "en: an ad has no English text"


def test_everybody_notice_sql_is_the_query_it_was():
    from app.queue import admin as jobs

    users = "u.deletion_requested_at IS NULL AND ($1::uuid[] IS NULL OR u.id = ANY($1::uuid[]))"
    assert (
        "INSERT INTO notifications (id, user_id, type, title, body, target, read_at, created_at, "
        "source) SELECT gen_random_uuid(), u.id, 'NOTICE', $2, $3, $4, NULL, $5, 'push' "
        "FROM users u WHERE " + users) == jobs._WRITE_NOTICES
    assert (
        "SELECT d.token, d.app FROM user_devices d JOIN users u ON u.id = d.user_id WHERE " + users
    ) == jobs._NOTICE_DEVICES
    address = jobs._NOTICE_ADDRESS
    assert (
        "SELECT DISTINCT lower(" + address + ") AS email FROM users u WHERE " + address
        + " IS NOT NULL AND " + users + " ORDER BY 1") == jobs._NOTICE_EMAILS
    assert jobs._WRITE_NOTICES_KO == jobs._WRITE_NOTICES + " AND NOT (" + jobs._ENGLISH + ")"
    assert jobs._WRITE_NOTICES_EN == jobs._WRITE_NOTICES + " AND " + jobs._ENGLISH
    assert jobs._ENGLISH == "coalesce(u.locale, 'ko') LIKE 'en%'"


async def test_an_english_send_mails_under_its_own_key():
    db = FakeNoticeDb()
    mails = []

    async def push(messages, refused):
        return len(messages)

    async def mail(key, emails, notice_mail):
        mails.append((key, emails, notice_mail.subject))
        return len(emails)

    notice = dated(parse_notice({**BODY, "en": {**EN, "url": "https://push.example/en"}}), NOW)
    sent = await broadcast(db, notice, NOW, push, mail)
    assert (sent["devices"], sent["emails"], sent["emailed"]) == (150, 2, 2)
    assert mails == [
        ("terms-1.1", ["hr@company.example"], "2027년 1월 6일 약관 변경 안내"),
        ("terms-1.1-en", ["en@company.example"], "January 6, 2027"),
    ]


def test_send_and_schedule_refuse_a_notice_without_english_when_accounts_use_it():
    db = FakeNoticeDb(english=4)
    http = client(db, fake_mail)
    refused = http.post("/admin/notices", headers=AUTH, json=BODY)
    assert refused.status_code == 400
    assert refused.json()["error"] == {
        "code": "VALIDATION_ERROR", "field": "en",
        "message": "en: is required, 4 receiving accounts use English"}
    later = (NOW + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    assert http.post("/admin/notices", headers=AUTH, json={**BODY, "publishAt": later}).status_code == 400
    dry = http.post("/admin/notices", headers=AUTH, json={**BODY, "dryRun": True})
    assert dry.status_code == 200 and dry.json()["data"]["english"] == 4
    assert dry.json()["data"]["en"] is None
    assert db.claimed == []
