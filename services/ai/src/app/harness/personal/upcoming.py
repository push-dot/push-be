from __future__ import annotations

import logging
from datetime import UTC, date, datetime, time, timedelta
from typing import TYPE_CHECKING, Any
from uuid import UUID

from app.framework.untrusted import as_data
from app.harness.personal.tasks import other_active_jobs
from app.harness.turn_zone import SEOUL as KST
from app.harness.turn_zone import turn_zone
from app.infrastructure.posting_match import company_stays

if TYPE_CHECKING:
    from app.db import DB

WEEKDAYS = "월화수목금토일"
UPCOMING_NOTE = "해당 항목이 있으면 답 첫머리에 한 문장만 먼저 언급해요"

_FIRST_TURN = (
    "SELECT 1 FROM messages "
    "WHERE conversation_id = $1 AND role = 'ASSISTANT' AND created_at >= $2 LIMIT 1"
)
_EVENTS = (
    "SELECT id, type, title, starts_at FROM calendar_events "
    "WHERE user_id = $1 AND starts_at >= $2 AND starts_at < $3 "
    "AND connection_consented(user_id, source) "
    "ORDER BY starts_at ASC, id ASC LIMIT 10"
)
_DEADLINES = (
    "SELECT p.id, p.title, p.deadline FROM bookmarks b "
    "JOIN job_postings p ON p.id = b.posting_id "
    "WHERE b.user_id = $1 AND p.closed_at IS NULL AND p.deadline IS NOT NULL "
    f"AND {company_stays('p.company_id')} "
    "AND p.deadline >= $2::date AND p.deadline <= $3::date "
    "ORDER BY p.deadline ASC, p.id ASC LIMIT 10"
)
_APPLICATIONS = (
    "SELECT id, company, title, stage, updated_at FROM applications "
    "WHERE user_id = $1 AND updated_at >= $2 "
    "ORDER BY updated_at DESC, id DESC LIMIT 10"
)


def _uuid(value: object) -> UUID | None:
    try:
        return value if isinstance(value, UUID) else UUID(str(value))
    except (TypeError, ValueError):
        return None


def _field(row: Any, key: str) -> Any:
    try:
        return row[key]
    except (KeyError, IndexError, TypeError):
        return None


def _as_datetime(value: object) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo is not None else value.replace(tzinfo=UTC)
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)
    return None


def _as_date(value: object) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        try:
            return date.fromisoformat(value[:10])
        except ValueError:
            return None
    return None


def _format_datetime(value: datetime) -> str:
    local = value.astimezone(turn_zone.get())
    return f"{local.month}월 {local.day}일({WEEKDAYS[local.weekday()]}) {local:%H:%M}"


def _format_date(value: date) -> str:
    return f"{value.month}월 {value.day}일({WEEKDAYS[value.weekday()]})"


async def _rows(db: DB, sql: str, *args: object) -> list[Any]:
    try:
        return list(await db.q().fetch(sql, *args) or [])
    except Exception as exc:
        logging.getLogger(__name__).warning("upcoming rows not read: %s", type(exc).__name__)
        return []


def _event_lines(rows: list[Any]) -> list[str]:
    lines = []
    for row in rows:
        starts_at = _as_datetime(_field(row, "starts_at"))
        if starts_at is None:
            continue
        title = str(_field(row, "title") or "").strip()
        line = f"- {_format_datetime(starts_at)}"
        lines.append(f"{line} {title}" if title else line)
    return lines


def days_left(deadline: Any, now: datetime | None = None) -> int | None:
    """B-40: whole KST days from today to a posting deadline."""
    day = _as_date(deadline)
    if day is None:
        return None
    now = now or datetime.now(UTC)
    if now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    return (day - now.astimezone(KST).date()).days


def days_left_label(deadline: Any, now: datetime | None = None) -> str:
    left = days_left(deadline, now)
    if left is None:
        return ""
    if left == 0:
        return "D-day"
    return f"D-{left}" if left > 0 else f"D+{-left}"


def with_days_left(items: list[Any], now: datetime | None = None) -> list[Any]:
    """Add `days_left` to posting-shaped dicts that carry a deadline."""
    found = []
    for item in items:
        if isinstance(item, dict) and item.get("deadline"):
            left = days_left(item.get("deadline"), now)
            if left is not None:
                item = {**item, "days_left": left}
        found.append(item)
    return found


def _deadline_lines(rows: list[Any], now: datetime | None = None) -> list[str]:
    lines = []
    for row in rows:
        deadline = _as_date(_field(row, "deadline"))
        if deadline is None:
            continue
        title = str(_field(row, "title") or "").strip()
        label = days_left_label(deadline, now)
        line = f"- {_format_date(deadline)} 마감"
        if title:
            line = f"{line} {title}"
        lines.append(f"{line} ({label})" if label else line)
    return lines


def _application_lines(rows: list[Any]) -> list[str]:
    lines = []
    for row in rows:
        company = str(_field(row, "company") or "").strip()
        title = str(_field(row, "title") or "").strip()
        stage = str(_field(row, "stage") or "").strip()
        label = " ".join(part for part in (company, title) if part) or "지원"
        lines.append(f"- {label} · {stage}" if stage else f"- {label}")
    return lines


def _section(title: str, lines: list[str]) -> str | None:
    return "\n".join([title, *lines]) if lines else None


async def upcoming_context(db: DB | None, user_id: UUID | str | None, conversation_id: UUID | str | None, conversation: object, *, now: datetime | None = None) -> str | None:
    """The Push Bot's first-turn-of-the-KST-day schedule block, or None."""
    if not isinstance(conversation, dict) or conversation.get("company_id"):
        return None
    bot = conversation.get("bot")
    if not isinstance(bot, dict) or bot.get("kind") != "push":
        return None
    uid, cid = _uuid(user_id), _uuid(conversation_id)
    if db is None or uid is None or cid is None:
        return None
    now = now or datetime.now(UTC)
    if now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    zone = turn_zone.get()
    local_now = now.astimezone(zone)
    day_start = datetime.combine(local_now.date(), time.min, tzinfo=zone).astimezone(UTC)
    try:
        seen = await db.q().fetchrow(_FIRST_TURN, cid, day_start)
    except Exception as exc:
        logging.getLogger(__name__).warning("first turn not read: %s", type(exc).__name__)
        return None
    if seen:
        return None
    today = now.astimezone(KST).date()
    events, deadlines, applications = (
        await _rows(db, _EVENTS, uid, now, now + timedelta(hours=48)),
        await _rows(db, _DEADLINES, uid, today, today + timedelta(days=3)),
        await _rows(db, _APPLICATIONS, uid, now - timedelta(hours=24)),
    )
    sections = [
        section
        for section in (
            _section("다가오는 일정", _event_lines(events)),
            _section("마감 임박", _deadline_lines(deadlines, now)),
            _section("최근 지원 단계 변경", _application_lines(applications)),
        )
        if section is not None
    ]
    if not sections:
        return None
    return UPCOMING_NOTE + "\n" + as_data("\n\n".join(sections), "upcoming")


upcoming_block = upcoming_context


ACTIVE_WORK_NOTE = "지금 사용자에게 열려 있는 일이에요. 답에 꼭 필요할 때만 참고해요."

_ACTIVE_WORK_SQL = """
SELECT kind, line FROM (
    SELECT 'card' AS kind,
           '대기 카드: ' || COALESCE(NULLIF(a.title, ''), a.kind) AS line,
           a.created_at AS sort_at
    FROM approvals a
    WHERE a.user_id = $1 AND a.status = 'PENDING'
      AND NOT EXISTS (SELECT 1 FROM conversations c
                      WHERE c.id = a.conversation_id AND c.company_id IS NOT NULL)
    UNION ALL
    SELECT 'deadline' AS kind,
           '마감: ' || p.title || ' (' || to_char(p.deadline, 'MM-DD') || ')' AS line,
           p.deadline::timestamptz AS sort_at
    FROM bookmarks b
    JOIN job_postings p ON p.id = b.posting_id
    WHERE b.user_id = $1 AND p.closed_at IS NULL AND p.deadline IS NOT NULL
      AND """ + company_stays("p.company_id") + """
      AND p.deadline >= $2::date AND p.deadline <= $3::date
    UNION ALL
    SELECT 'interview' AS kind,
           '면접: ' || c.title || ' (' ||
               to_char(c.starts_at AT TIME ZONE $8, 'MM-DD HH24:MI') || ')' AS line,
           c.starts_at AS sort_at
    FROM calendar_events c
    WHERE c.user_id = $1 AND c.type = 'INTERVIEW'
      AND c.starts_at >= $4 AND c.starts_at < $5
      AND connection_consented(c.user_id, c.source)
    UNION ALL
    SELECT 'job' AS kind,
           '진행 중인 작업: ' || j.type || ' (' || j.status || ')' AS line,
           j.created_at AS sort_at
    FROM ai_jobs j
    WHERE j.user_id = $1 AND """ + other_active_jobs("$7") + """
    UNION ALL
    SELECT 'application' AS kind,
           '지원 변경: ' || a.company || ' ' || a.title || ' (' || a.stage || ')' AS line,
           a.updated_at AS sort_at
    FROM applications a
    WHERE a.user_id = $1 AND a.updated_at >= $6
) lines
ORDER BY sort_at ASC
LIMIT 20
"""


async def active_work_lines(
    db: Any, user_id: Any, *, job_id: Any = None, now: datetime | None = None
) -> str | None:
    """O-61: pending cards, deadlines, interviews, running jobs and application changes.

    One query, five sources.
    """
    uid = _uuid(user_id)
    if db is None or uid is None:
        return None
    now = now or datetime.now(UTC)
    if now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    today = now.astimezone(KST).date()
    rows = await _rows(
        db,
        _ACTIVE_WORK_SQL,
        uid,
        today,
        today + timedelta(days=3),
        now,
        now + timedelta(days=7),
        now - timedelta(hours=24),
        _uuid(job_id),
        turn_zone.get().key,
    )
    lines = [
        f"- {line}"
        for line in (str(_field(row, "line") or "").strip() for row in rows)
        if line
    ]
    if not lines:
        return None
    return ACTIVE_WORK_NOTE + "\n" + as_data("\n".join(lines), "active_work", None)


_COMPANY_BOTS = """
SELECT b.id, b.display_name, b.company_name, c.id AS conversation_id
FROM bots b
JOIN LATERAL (
    SELECT id, updated_at FROM conversations
    WHERE bot_id = b.id
    ORDER BY updated_at DESC, id DESC
    LIMIT 1
) c ON true
WHERE b.user_id = $1 AND b.kind = 'company' AND b.deleted_at IS NULL
ORDER BY c.updated_at DESC, b.id ASC
LIMIT 5
"""


async def company_bot_lines(db: Any, user_id: Any) -> str | None:
    """O-66: for the Push Bot only, the latest message of up to five company Bots."""
    from app.conversation_text import latest_dialogue

    uid = _uuid(user_id)
    if db is None or uid is None:
        return None
    try:
        bots = list(await db.q().fetch(_COMPANY_BOTS, uid) or [])
    except Exception as exc:
        logging.getLogger(__name__).warning("company bots not read: %s", type(exc).__name__)
        return None
    if not bots:
        return None
    conversation_ids = [_field(row, "conversation_id") for row in bots]
    try:
        latest = await latest_dialogue(db, conversation_ids)
    except Exception as exc:
        logging.getLogger(__name__).warning("latest dialogue not read: %s", type(exc).__name__)
        return None
    lines = []
    for row in bots:
        cid = str(_field(row, "conversation_id") or "")
        message = latest.get(cid)
        if not message or not message.get("text"):
            continue
        name = str(_field(row, "company_name") or _field(row, "display_name") or "회사 Bot").strip()
        who = "사용자" if message.get("role") == "USER" else "Bot"
        text = " ".join(str(message.get("text") or "").split())[:200]
        lines.append(f"- {name} · {who}: {text}")
    if not lines:
        return None
    return as_data("\n".join(lines), "company_bots", None)
