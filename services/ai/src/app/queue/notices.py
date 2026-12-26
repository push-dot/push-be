from __future__ import annotations

import logging
import re
from collections import Counter
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime, timedelta
from typing import TYPE_CHECKING, Any
from uuid import UUID
from zoneinfo import ZoneInfo

import httpx

from app.clock import utcnow
from app.workers.handlers.notify import ExpoUnavailable, data_for

if TYPE_CHECKING:
    from app.queue.admin import AdminJobs
    from app.queue.pg_jobs import PgJobs

KEY = re.compile(r"^[a-z0-9][a-z0-9.-]{0,63}$")
PUSH_BATCH = 100
MAIL_BATCH = 100
RESEND_BATCH = "https://api.resend.com/emails/batch"
NOTICE_DAYS = 30
PUBLISH_AHEAD = timedelta(days=60)
DUE_NOTICE_BATCH = 50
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
    publish_at: datetime | None = None
    push: bool = True

    @property
    def target(self) -> dict[str, Any]:
        day = self.effective_on.isoformat() if self.effective_on else None
        return {"kind": "notice", "id": self.key, "url": self.url, "effectiveOn": day}


def effective_on(now: datetime) -> date:
    return now.astimezone(SEOUL).date() + timedelta(days=NOTICE_DAYS)


def in_quiet_hours(now: datetime) -> bool:
    hour = now.astimezone(SEOUL).hour
    return hour >= 21 or hour < 8


def korean_day(day: date) -> str:
    return f"{day.year}년 {day.month}월 {day.day}일"


def iso_instant(value: datetime | None) -> str | None:
    return value.isoformat().replace("+00:00", "Z") if value is not None else None


def _instant(raw: object, field: str) -> datetime:
    if not isinstance(raw, str) or not raw.strip():
        raise NoticeError(field, "must be an ISO timestamp")
    try:
        value = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError:
        raise NoticeError(field, "must be an ISO timestamp") from None
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value


def notice_payload(notice: Notice) -> dict[str, Any]:
    """The parsed notice as JSON, so a scheduled row can be sent later."""
    return {
        "key": notice.key,
        "title": notice.title,
        "body": notice.body,
        "url": notice.url,
        "userIds": [str(user_id) for user_id in notice.user_ids]
        if notice.user_ids is not None else None,
        "mail": {"subject": notice.mail.subject, "text": notice.mail.text, "html": notice.mail.html}
        if notice.mail is not None else None,
        "kind": notice.kind,
        "push": notice.push,
        "publishAt": iso_instant(notice.publish_at),
    }


def _row_payload(row: Any) -> dict[str, Any]:
    payload = row.get("payload")
    if payload:
        return {key: payload.get(key) for key in
                ("key", "title", "body", "url", "userIds", "mail", "kind", "push", "publishAt")
                if key in payload}
    target = row["target"] or {}
    user_ids = row["user_ids"]
    return {
        "key": row["key"],
        "title": row["title"],
        "body": row["body"],
        "url": target.get("url") or "https://push.example/",
        "userIds": [str(user_id) for user_id in user_ids] if user_ids else None,
        "kind": "ad" if target.get("kind") == "ad" else "notice",
        "publishAt": iso_instant(row["publish_at"]),
    }


def notice_from_row(row: Any) -> Notice:
    raw = _row_payload(row)
    publish_at = raw.pop("publishAt", None)
    notice = parse_notice(raw)
    return replace(notice, publish_at=_instant(publish_at, "publishAt")) if publish_at else notice


def edited_notice(row: Any, changes: dict[str, Any], now: datetime) -> tuple[Notice, Notice]:
    """The parsed and dated notice after applying the editable fields of a PATCH body."""
    if "publishAt" in changes and not isinstance(changes["publishAt"], str):
        raise NoticeError("publishAt", "must be an ISO timestamp")
    raw = _row_payload(row)
    for field in ("title", "body", "url", "mail", "publishAt"):
        if field in changes:
            raw[field] = changes[field]
    raw["key"] = row["key"]
    parsed = parse_notice(raw, now)
    return parsed, dated(parsed, now)


def dated(notice: Notice, now: datetime) -> Notice:
    """The effective day is the publish day (or the send day) + 30, so the copy names it as
    {effectiveOn} and gets it here."""
    day = effective_on(notice.publish_at or now)

    def fill(text: str) -> str:
        return text.replace(EFFECTIVE_ON, korean_day(day))

    mail = notice.mail and NoticeMail(fill(notice.mail.subject), fill(notice.mail.text), fill(notice.mail.html))
    return replace(notice, title=fill(notice.title), body=fill(notice.body), mail=mail, effective_on=day)


def preview(notice: Notice, audience: dict[str, Any]) -> dict[str, Any]:
    mail = notice.mail and {"subject": notice.mail.subject, "text": notice.mail.text}
    return {"key": notice.key, "kind": notice.kind, "effectiveOn": notice.target["effectiveOn"],
            "title": notice.title, "body": notice.body, "target": notice.target, "mail": mail,
            **audience}


Push = Callable[[list[dict[str, Any]], Counter[str]], Awaitable[int]]
Mail = Callable[[str, list[str], NoticeMail], Awaitable[int]]


def _text(raw: dict[str, Any], field: str, limit: int) -> str:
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


def parse_notice(raw: object, now: datetime | None = None) -> Notice:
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
    # false: the in-app notice only, no device push.
    push = raw.get("push", True)
    if not isinstance(push, bool):
        raise NoticeError("push", "must be a boolean")
    publish_at = None
    if raw.get("publishAt") is not None:
        publish_at = _instant(raw.get("publishAt"), "publishAt")
        now = now or utcnow()
        if publish_at <= now:
            raise NoticeError("publishAt", "must be in the future")
        if publish_at > now + PUBLISH_AHEAD:
            raise NoticeError("publishAt", "must be at most 60 days ahead")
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
    return Notice(key, title, body, url, _user_ids(raw.get("userIds")), mail, dry_run, kind=kind,
                  publish_at=publish_at, push=push)


async def _deliver(db: AdminJobs, notice: Notice, recipients: int, devices: list[dict[str, Any]], emails: list[str], now: datetime, push: Push | None,
                  mail: Mail | None) -> dict[str, Any]:
    messages = [{"app": device["app"], "to": device["token"], "title": notice.title, "body": notice.body,
                 "data": data_for(device["app"], notice.target)} for device in devices] if notice.push else []
    refused: Counter[str]
    pushed, refused = 0, Counter()
    if push is not None:
        for start in range(0, len(messages), PUSH_BATCH):
            batch = messages[start:start + PUSH_BATCH]
            try:
                pushed += await push(batch, refused)
            except ExpoUnavailable:
                refused["unavailable"] += len(batch)
    emailed = await mail(notice.key, emails, notice.mail) if mail is not None and notice.mail is not None else 0
    await db.finish_notice(notice.key, pushed, dict(refused), emailed, now)
    return {"key": notice.key, "effectiveOn": notice.target["effectiveOn"],
            "recipients": recipients, "devices": len(messages), "pushed": pushed,
            "pushRefused": dict(refused),
            "emails": len(emails), "emailed": emailed}


async def broadcast(db: AdminJobs, notice: Notice, now: datetime, push: Push | None, mail: Mail | None) -> dict[str, Any] | None:
    """Writes one NOTICE per selected account in one transaction, then pushes every device and mails
    the recipients. None when the key was sent before. The notice must be dated."""
    claimed = await db.claim_notice(notice, now)
    if claimed is None:
        return None
    recipients, devices, emails = claimed
    return await _deliver(db, notice, recipients, devices, emails, now, push, mail)


async def send_due_notices(db: PgJobs, now: datetime, push: Push | None, mail: Mail | None) -> list[dict[str, Any]]:
    """Sends scheduled notices whose publish_at has come, one row at a time. The row lock is held
    until the send finishes, so two dispatchers never send the same notice. An ad that comes due
    during quiet hours waits for 08:00 KST."""
    sent = []
    for key in await db.due_notice_keys(now):
        async with db.conn.transaction():
            row = await db.lock_due_notice(key, now)
            if row is None:
                continue
            notice = dated(notice_from_row(row), now)
            if notice.kind == "ad" and in_quiet_hours(now):
                continue
            recipients, devices, emails = await db.write_notice(notice, now)
            sent.append(await _deliver(db, notice, recipients, devices, emails, now, push, mail))
            await db.log_admin_access("dispatcher", "POST", f"/admin/notices/{key}", 200,
                                      {"key": key, "action": "scheduled_send",
                                         "revision": row["revision"]})
    return sent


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
