from __future__ import annotations

from datetime import UTC, date, datetime, time, timedelta
from uuid import UUID
from zoneinfo import ZoneInfo

from app.framework.untrusted import as_data

KST = ZoneInfo("Asia/Seoul")
WEEKDAYS = "월화수목금토일"
UPCOMING_NOTE = "해당 항목이 있으면 답 첫머리에 한 문장만 먼저 언급해요"

_FIRST_TURN = (
    "SELECT 1 FROM messages "
    "WHERE conversation_id = $1 AND role = 'ASSISTANT' AND created_at >= $2 LIMIT 1"
)
_EVENTS = (
    "SELECT id, type, title, starts_at FROM calendar_events "
    "WHERE user_id = $1 AND starts_at >= $2 AND starts_at < $3 "
    "ORDER BY starts_at ASC, id ASC LIMIT 10"
)
_DEADLINES = (
    "SELECT p.id, p.title, p.deadline FROM bookmarks b "
    "JOIN job_postings p ON p.id = b.posting_id "
    "WHERE b.user_id = $1 AND p.closed_at IS NULL AND p.deadline IS NOT NULL "
    "AND p.deadline >= $2::date AND p.deadline <= $3::date "
    "ORDER BY p.deadline ASC, p.id ASC LIMIT 10"
)
_APPLICATIONS = (
    "SELECT id, company, title, stage, updated_at FROM applications "
    "WHERE user_id = $1 AND updated_at >= $2 "
    "ORDER BY updated_at DESC, id DESC LIMIT 10"
)


def _uuid(value) -> UUID | None:
    try:
        return value if isinstance(value, UUID) else UUID(str(value))
    except (TypeError, ValueError):
        return None


def _field(row, key):
    try:
        return row[key]
    except (KeyError, IndexError, TypeError):
        return None


def _as_datetime(value) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo is not None else value.replace(tzinfo=UTC)
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)
    return None


def _as_date(value) -> date | None:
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
    local = value.astimezone(KST)
    return f"{local.month}월 {local.day}일({WEEKDAYS[local.weekday()]}) {local:%H:%M}"


def _format_date(value: date) -> str:
    return f"{value.month}월 {value.day}일({WEEKDAYS[value.weekday()]})"


async def _rows(db, sql: str, *args) -> list:
    try:
        return list(await db.q().fetch(sql, *args) or [])
    except Exception:
        return []


def _event_lines(rows: list) -> list[str]:
    lines = []
    for row in rows:
        starts_at = _as_datetime(_field(row, "starts_at"))
        if starts_at is None:
            continue
        title = str(_field(row, "title") or "").strip()
        line = f"- {_format_datetime(starts_at)}"
        lines.append(f"{line} {title}" if title else line)
    return lines


def _deadline_lines(rows: list) -> list[str]:
    lines = []
    for row in rows:
        deadline = _as_date(_field(row, "deadline"))
        if deadline is None:
            continue
        title = str(_field(row, "title") or "").strip()
        line = f"- {_format_date(deadline)} 마감"
        lines.append(f"{line} {title}" if title else line)
    return lines


def _application_lines(rows: list) -> list[str]:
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


async def upcoming_context(db, user_id, conversation_id, conversation, *, now=None) -> str | None:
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
    kst_now = now.astimezone(KST)
    kst_start = datetime.combine(kst_now.date(), time.min, tzinfo=KST).astimezone(UTC)
    try:
        seen = await db.q().fetchrow(_FIRST_TURN, cid, kst_start)
    except Exception:
        return None
    if seen:
        return None
    today = kst_now.date()
    events, deadlines, applications = (
        await _rows(db, _EVENTS, uid, now, now + timedelta(hours=48)),
        await _rows(db, _DEADLINES, uid, today, today + timedelta(days=3)),
        await _rows(db, _APPLICATIONS, uid, now - timedelta(hours=24)),
    )
    sections = [
        section
        for section in (
            _section("다가오는 일정", _event_lines(events)),
            _section("마감 임박", _deadline_lines(deadlines)),
            _section("최근 지원 단계 변경", _application_lines(applications)),
        )
        if section is not None
    ]
    if not sections:
        return None
    return UPCOMING_NOTE + "\n" + as_data("\n\n".join(sections), "upcoming")


upcoming_block = upcoming_context
