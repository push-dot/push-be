import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from uuid import UUID
from zoneinfo import ZoneInfo

import httpx

from app.workers.handlers.notify import data_for

KEY = re.compile(r"^[a-z0-9][a-z0-9.-]{0,63}$")
PUSH_BATCH = 100
MAIL_BATCH = 100
RESEND_BATCH = "https://api.resend.com/emails/batch"
NOTICE_DAYS = 30
SEOUL = ZoneInfo("Asia/Seoul")
EFFECTIVE_ON = "{effectiveOn}"

logger = logging.getLogger(__name__)


class NoticeError(ValueError):
    def __init__(self, field: str, message: str):
        super().__init__(f"{field}: {message}")
        self.field = field


@dataclass(frozen=True)
class NoticeMail:
    subject: str
    text: str
    html: str


@dataclass(frozen=True)
class Notice:
    key: str
    title: str
    body: str
    url: str
    user_ids: list[UUID] | None
    mail: NoticeMail | None
    dry_run: bool
    effective_on: date | None = None
    kind: str = "notice"

    @property
    def target(self) -> dict:
        day = self.effective_on.isoformat() if self.effective_on else None
        return {"kind": "notice", "id": self.key, "url": self.url, "effectiveOn": day}


def effective_on(now: datetime) -> date:
    return now.astimezone(SEOUL).date() + timedelta(days=NOTICE_DAYS)


def in_quiet_hours(now: datetime) -> bool:
    hour = now.astimezone(SEOUL).hour
    return hour >= 21 or hour < 8


def korean_day(day: date) -> str:
    return f"{day.year}년 {day.month}월 {day.day}일"


def dated(notice: Notice, now: datetime) -> Notice:
    """The effective day is the send day + 30, so the copy names it as {effectiveOn} and gets it here."""
    day = effective_on(now)

    def fill(text: str) -> str:
        return text.replace(EFFECTIVE_ON, korean_day(day))

    mail = notice.mail and NoticeMail(fill(notice.mail.subject), fill(notice.mail.text), fill(notice.mail.html))
    return replace(notice, title=fill(notice.title), body=fill(notice.body), mail=mail, effective_on=day)


def preview(notice: Notice, audience: dict) -> dict:
    mail = notice.mail and {"subject": notice.mail.subject, "text": notice.mail.text}
    return {"key": notice.key, "kind": notice.kind, "effectiveOn": notice.target["effectiveOn"],
            "title": notice.title, "body": notice.body, "target": notice.target, "mail": mail,
            **audience}


Push = Callable[[list[dict]], Awaitable[int]]
Mail = Callable[[str, list[str], NoticeMail], Awaitable[int]]


def _text(raw: dict, field: str, limit: int) -> str:
    value = raw.get(field)
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise NoticeError(field, f"must be a non-empty string of at most {limit} characters")
    return value.strip()


def _user_ids(raw: object) -> list[UUID] | None:
    if raw is None:
        return None
    if not isinstance(raw, list) or not raw or len(raw) > 100:
        raise NoticeError("userIds", "must be a list of 1 to 100 user ids")
    try:
        return [UUID(str(value)) for value in raw]
    except ValueError:
        raise NoticeError("userIds", "must be user ids") from None


def _mail(raw: object) -> NoticeMail | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise NoticeError("mail", "must be an object with subject, text and html")
    return NoticeMail(_text(raw, "subject", 200), _text(raw, "text", 20000), _text(raw, "html", 50000))


def parse_notice(raw: object) -> Notice:
    if not isinstance(raw, dict):
        raise NoticeError("body", "must be a JSON object")
    key = raw.get("key")
    if not isinstance(key, str) or not KEY.match(key):
        raise NoticeError("key", "must match ^[a-z0-9][a-z0-9.-]{0,63}$")
    kind = raw.get("kind", "notice")
    if kind not in ("notice", "ad"):
        raise NoticeError("kind", 'must be "notice" or "ad"')
    url = _text(raw, "url", 500)
    if not url.startswith("https://"):
        raise NoticeError("url", "must be an https URL")
    dry_run = raw.get("dryRun", False)
    if not isinstance(dry_run, bool):
        raise NoticeError("dryRun", "must be a boolean")
    title = _text(raw, "title", 100)
    body = _text(raw, "body", 1000)
    mail = _mail(raw.get("mail"))
    if kind == "ad":
        if not title.startswith("(광고)"):
            raise NoticeError("title", 'an ad title must start with "(광고)"')
        if mail is not None and not mail.subject.startswith("(광고)"):
            raise NoticeError("subject", 'an ad mail subject must start with "(광고)"')
        if "수신 거부" not in body:
            raise NoticeError("body", 'an ad body must contain the "수신 거부" opt-out path')
        if mail is not None:
            if "수신 거부" not in mail.text:
                raise NoticeError("text", 'ad mail text must contain the "수신 거부" opt-out path')
            if "수신 거부" not in mail.html:
                raise NoticeError("html", 'ad mail html must contain the "수신 거부" opt-out path')
    return Notice(key, title, body, url, _user_ids(raw.get("userIds")), mail, dry_run, kind=kind)


async def broadcast(db, notice: Notice, now, push: Push | None, mail: Mail | None) -> dict | None:
    """Writes one NOTICE per selected account in one transaction, then pushes every device and mails
    the recipients. None when the key was sent before. The notice must be dated."""
    claimed = await db.claim_notice(notice, now)
    if claimed is None:
        return None
    recipients, devices, emails = claimed
    messages = [{"to": device["token"], "title": notice.title, "body": notice.body,
                 "data": data_for(device["app"], notice.target)} for device in devices]
    pushed = 0
    if push is not None:
        for start in range(0, len(messages), PUSH_BATCH):
            pushed += await push(messages[start:start + PUSH_BATCH])
    emailed = await mail(notice.key, emails, notice.mail) if mail is not None and notice.mail is not None else 0
    await db.finish_notice(notice.key, pushed, emailed, now)
    return {"key": notice.key, "effectiveOn": notice.target["effectiveOn"], "recipients": recipients, "devices": len(messages), "pushed": pushed,
            "emails": len(emails), "emailed": emailed}


def resend_batch(client: httpx.AsyncClient, api_key: str, sender: str) -> Mail:
    async def send(key: str, emails: list[str], mail: NoticeMail) -> int:
        sent = 0
        for start in range(0, len(emails), MAIL_BATCH):
            chunk = emails[start:start + MAIL_BATCH]
            body = [{"from": sender, "to": [to], "subject": mail.subject, "text": mail.text, "html": mail.html}
                    for to in chunk]
            try:
                res = await client.post(RESEND_BATCH, json=body, headers={
                    "authorization": "Bearer " + api_key, "idempotency-key": f"notice-{key}-{start}"})
            except httpx.HTTPError:
                logger.warning("notice mail batch %s failed to send", start)
                continue
            if res.is_success:
                sent += len(chunk)
            else:
                logger.warning("notice mail batch %s rejected: %s", start, res.status_code)
        return sent
    return send
