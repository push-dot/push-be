from datetime import UTC, date, datetime
from uuid import uuid4

import httpx
import pytest
from fakeredis.aioredis import FakeRedis
from fastapi.testclient import TestClient

from app.queue.dispatcher import Dispatcher, kick_app
from app.queue.notices import (
    NoticeError,
    NoticeMail,
    broadcast,
    dated,
    effective_on,
    parse_notice,
    resend_batch,
)
from app.queue.streams import StreamQueue

NOW = datetime(2026, 12, 6, 16, 30, tzinfo=UTC)
AUTH = {"authorization": "Bearer admin-secret"}
BODY = {
    "key": "terms-1.1",
    "title": "약관이 바뀌어요",
    "body": "{effectiveOn}부터 바뀐 약관이 적용돼요.",
    "url": "https://push.example/terms",
    "mail": {"subject": "{effectiveOn} 약관 변경 안내", "text": "{effectiveOn}부터", "html": "<p>{effectiveOn}부터</p>"},
}


class FakeNoticeDb:
    def __init__(self, sent=False):
        self.sent = sent
        self.claimed = []
        self.finished = []

    async def close(self):
        pass

    async def notice_audience(self, user_ids):
        return {"personal": 2, "employer": 1, "emails": 1, "devices": 3}

    async def claim_notice(self, notice, now):
        if self.sent:
            return None
        self.claimed.append(notice)
        devices = [{"token": f"ExponentPushToken[{i}]", "app": "push" if i else "push-bot"} for i in range(150)]
        return 3, devices, ["hr@company.example"]

    async def finish_notice(self, key, pushed, refused, emailed, now):
        self.finished.append((key, pushed, refused, emailed))


def test_effective_day_is_the_seoul_send_day_plus_30():
    assert effective_on(NOW) == date(2027, 1, 6)
    assert effective_on(datetime(2026, 12, 6, 14, 59, tzinfo=UTC)) == date(2027, 1, 5)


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


def client(db, mail=None):
    async def open_db():
        return db

    dispatcher = Dispatcher(StreamQueue(FakeRedis(decode_responses=True)), open_db, "kick",
                            admin_token="admin-secret", now=lambda: NOW, mail=mail)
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
