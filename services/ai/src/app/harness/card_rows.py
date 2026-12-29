"""The detail rows of every approval card: the exact values the tool sends, read from its arguments.

The model's own words never fill a row. An id is said by the name of the user's own record. A tool
with its own display hook keeps it; every other tool gets its rows here, so no card asks blind.
"""

from __future__ import annotations

import hashlib
import logging
import re
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any
from uuid import UUID

from app.harness.reply_lang import turn_lang
from app.harness.turn_zone import SEOUL, turn_zone
from app.infrastructure.posting_match import company_stays

if TYPE_CHECKING:
    from app.db import DB

KST = SEOUL
VALUE_LIMIT = 2_000
# When a dict is set here, the record names a card was built from are kept in it, whole.
card_read: ContextVar[dict[str, str] | None] = ContextVar("card_read", default=None)


def memory_hash(approval_id: str, text: str) -> str:
    """What a card keeps of the memory it shows, so that a changed memory is not deleted."""
    return hashlib.sha256(f"{approval_id}\n{text}".encode()).hexdigest()
UNKNOWN = "이름을 확인하지 못했어요"

# Never shown: they guard the write, or only steer the flow it opens (targets,
# experience_in_message, experience_quotes), and say nothing to a person.
INTERNAL = frozenset(
    {"expected_revision", "snapshot_id", "form_hash", "version_id", "job_id", "slug",
     "targets", "experience_in_message", "experience_quotes"}
)

LABELS = {
    "title": "제목",
    "body": "내용",
    "text": "내용",
    "note": "확인할 내용",
    "message": "메시지",
    "kind": "종류",
    "type": "종류",
    "category": "게시판",
    "status": "상태",
    "stage": "단계",
    "due_at": "기한",
    "at": "시각",
    "starts_at": "시작",
    "ends_at": "끝",
    "location": "장소",
    "attendees": "참석자",
    "pinned": "항상 기억",
    "display_name": "이름",
    "headline": "헤드라인",
    "url": "주소",
    "label": "버튼",
    "site": "사이트",
    "i": "화면 항목 번호",
    "value": "고를 값",
    "field": "입력 칸",
    "before": "지금 문장",
    "after": "바꿀 문장",
    "instruction": "고칠 내용",
    "description": "공고 내용",
    "job_category": "직군",
    "career_min": "최소 경력(년)",
    "career_max": "최대 경력(년)",
    "employment_type": "고용 형태",
    "skills": "기술",
    "requirements": "자격 요건",
    "preferred": "우대 사항",
    "page_id": "Notion 페이지",
    "repo_full_name": "GitHub 저장소",
    "ref": "브랜치",
    "prompt": "Code에 보낼 내용",
}
_TOOL_LABELS = {
    ("create_calendar_event", "title"): "일정",
    ("create_google_event", "title"): "일정",
    ("update_calendar_event", "title"): "새 이름",
    ("upsert_task", "title"): "할 일",
    ("draft_posting", "location"): "근무지",
}

CALENDAR = "연결한 Google 계정의 기본 캘린더"
_CALENDAR_NAME = "SELECT calendar_name FROM google_integrations WHERE user_id = $1"

# Rows that no argument carries.
_FIXED = {
    "watch_calendar": [("켤 알림", "연결한 Google 캘린더의 일정이 바뀔 때")],
    "start_document": [("만들 것", "새 서류")],
    "start_posting": [("만들 것", "새 공고 초안")],
    "site_close": [("닫을 것", "지금 열린 사이트")],
    "publish_posting": [("바뀌는 것", "누구나 볼 수 있게 공개돼요")],
    "close_posting": [("바뀌는 것", "새 지원을 더 받지 않아요")],
}

VALUES = {
    "DISCOVERED": "관심",
    "PREPARING": "준비 중",
    "READY": "지원 준비 완료",
    "APPLIED": "지원함",
    "SCREENING": "서류 심사",
    "INTERVIEW": "면접",
    "OFFER": "합격 제안",
    "ACCEPTED": "입사 확정",
    "REJECTED": "불합격",
    "WITHDRAWN": "지원 취소",
    "DEADLINE": "마감",
    "FOLLOW_UP": "다시 확인",
    "CUSTOM": "일정",
    "COFFEE_CHAT": "커피챗",
    "fact": "사실",
    "preference": "선호",
    "rule": "규칙",
    "decision": "결정",
    "open": "할 일",
    "waiting": "기다리는 중",
    "done": "완료",
    "canceled": "취소",
    "work": "회사 생활",
    "dev": "개발",
    "daily": "일상",
    "career": "커리어",
    "talk": "자유",
    "coffeechat": "커피챗",
    "marketing": "마케팅",
    "data": "데이터",
    "design": "디자인",
    "plan": "기획",
    "sales": "영업",
    "hr": "인사",
    "ops": "운영",
    "full_time": "정규직",
    "contract": "계약직",
    "intern": "인턴",
    "freelance": "프리랜서",
    "dispatch": "파견직",
    "password": "비밀번호",
    "username": "아이디",
    "otp": "인증번호",
}
_CHOICES = frozenset(
    {"type", "kind", "category", "status", "stage", "job_category", "employment_type", "field"}
)
_TIMES = frozenset({"at", "due_at"})

_LISTS = {"document_ids": "document_id", "source_ids": "file_id"}

# field -> (label, sql). $1 is the id and $2 the user; a record of someone else is never named.
_NAMES = {
    "posting_id": (
        "공고",
        "SELECT company || ' · ' || title AS name FROM job_postings "
        "WHERE id = $1 AND $2::uuid IS NOT NULL",
    ),
    "reference_posting_id": (
        "참고할 공고",
        "SELECT company || ' · ' || title AS name FROM "
        "job_postings WHERE id = $1 AND $2::uuid IS NOT NULL",
    ),
    "event_id": (
        "일정",
        "SELECT title AS name, starts_at, ends_at FROM calendar_events "
        "WHERE id = $1 AND user_id = $2",
    ),
    "calendar_event_id": (
        "연결할 일정",
        "SELECT title AS name FROM calendar_events WHERE id = $1 AND user_id = $2",
    ),
    "application_id": (
        "지원",
        "SELECT concat_ws(' · ', NULLIF(company, ''), title) AS name "
        "FROM applications WHERE id = $1 AND user_id = $2",
    ),
    "document_id": ("서류", "SELECT title AS name FROM documents WHERE id = $1 AND user_id = $2"),
    "interview_id": ("면접", "SELECT title AS name FROM interviews WHERE id = $1 AND user_id = $2"),
    "memory_id": (
        "지울 기억",
        "SELECT text AS name FROM user_memories "
        "WHERE id = $1 AND user_id = $2 AND archived_at IS NULL",
    ),
    "task_id": ("지금 할 일", "SELECT title AS name FROM bot_tasks WHERE id = $1 AND user_id = $2"),
    "offer_id": (
        "제안",
        "SELECT concat_ws(' · ', u.display_name, left(o.message, 200)) AS name "
        "FROM offers o JOIN users u ON u.id = o.sender_id "
        # The sender reads it under the same rule as core-api (senderActs).
        "WHERE o.id = $1 AND (o.profile_user_id = $2::uuid OR (o.sender_id = $2::uuid AND CASE "
        "WHEN o.company_id IS NOT NULL THEN EXISTS (SELECT 1 FROM company_members om "
        "WHERE om.user_id = o.sender_id AND om.company_id = o.company_id) "
        "ELSE NOT EXISTS (SELECT 1 FROM users ou "
        "WHERE ou.id = o.sender_id AND ou.is_employer) END)) "
        # Unanswered and the company is being deleted: gone for the receiver.
        f"AND (o.status NOT IN ('SENT', 'READ') OR {company_stays('o.company_id')})",
    ),
    "profile_id": (
        "받는 사람",
        "SELECT display_name AS name FROM users WHERE id = $1 AND $2::uuid IS NOT NULL",
    ),
    "user_id": (
        "팔로우할 사람",
        "SELECT display_name AS name FROM users WHERE id = $1 AND $2::uuid IS NOT NULL",
    ),
    "post_id": ("글", "SELECT title AS name FROM posts WHERE id = $1 AND $2::uuid IS NOT NULL"),
    "file_id": ("파일", "SELECT file_name AS name FROM sources WHERE id = $1 AND user_id = $2"),
    "secret_ref": (
        "저장한 비밀",
        "SELECT label AS name FROM vault_secrets WHERE id = $1 AND user_id = $2",
    ),
}


# A Drive id is not a UUID; only a file the user picked has a row.
_DRIVE_FILE = "SELECT name FROM google_drive_files WHERE file_id = $1 AND user_id = $2"


class MissingItem(Exception):
    """The call names a record that is gone or is not the user's: there is nothing to ask."""


def shows(name: str) -> bool:
    """True when a card can say this argument. The registry test fails on a new one without it."""
    return (
        name in LABELS or name in _NAMES or name in INTERNAL or name in _LISTS or (name == "fields")
    )


def _snake(key: str) -> str:
    return "".join("_" + char.lower() if char.isupper() else char for char in key)


def _said(label: str, value: Any) -> dict[str, Any]:
    """verbatim: the user's or the tool's own value, never put through the English table."""
    text = str(value)
    if len(text) > VALUE_LIMIT:
        text = f"{text[:VALUE_LIMIT]}… ({len(text):,})"
    return {"label": label, "value": text, "verbatim": True}


def _instant(value: Any) -> datetime | None:
    try:
        at = value if isinstance(value, datetime) else datetime.fromisoformat(str(value))
    except ValueError:
        return None
    if at.tzinfo is None:
        return None
    # Z is how a machine writes it; the same instant in the user's time is what a person checks.
    zone = turn_zone.get()
    return at if zone is SEOUL and at.utcoffset() != timedelta(0) else at.astimezone(zone)


# A string that is one UTC instant and nothing else.
_UTC_INSTANT = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]+)?(?:Z|\+00:00)")


def local_times(value: Any) -> Any:
    """What the model reads of a tool result: each UTC instant as the same moment in the time zone of the turn.
    The fraction stays: some tools compare a time the model gives back."""
    if isinstance(value, dict):
        return {key: local_times(item) for key, item in value.items()}
    if isinstance(value, list):
        return [local_times(item) for item in value]
    found = _UTC_INSTANT.fullmatch(value) if isinstance(value, str) else None
    if found is None:
        return value
    try:
        at = datetime.fromisoformat(found[1] + "+00:00").astimezone(turn_zone.get())
    except (ValueError, OverflowError):
        return value
    return f"{at:%Y-%m-%dT%H:%M:%S}{found[2] or ''}{at:%:z}"


def _day(at: datetime) -> str:
    if turn_lang.get() == "en":
        return f"{at:%a, %b} {at.day}, {at.year}"
    return f"{at.year}년 {at.month}월 {at.day}일 ({'월화수목금토일'[at.weekday()]})"


def _clock(at: datetime) -> str:
    hour = at.hour % 12 or 12
    if turn_lang.get() == "en":
        return f"{hour}:{at:%M} {'AM' if at.hour < 12 else 'PM'}"
    return f"{'오전' if at.hour < 12 else '오후'} {hour}:{at:%M}"


def due_text(at: datetime | str, now: datetime) -> str | None:
    """A due time as a person says it, in Korea time. 23:59 is a day without a time."""
    instant = _instant(at)
    if instant is None:
        return None
    zone = turn_zone.get()
    due, today = instant.astimezone(zone), now.astimezone(zone).date()
    english = turn_lang.get() == "en"
    ahead = (due.date() - today).days
    if ahead in (0, 1):
        day = (("today", "tomorrow") if english else ("오늘", "내일"))[ahead]
    elif english:
        day = f"{due:%B} {due.day}" + ("" if due.year == today.year else f", {due.year}")
    else:
        year = "" if due.year == today.year else f"{due.year}년 "
        day = f"{year}{due.month}월 {due.day}일"
    if (due.hour, due.minute) == (23, 59):
        return f"by {day}" if english else f"{day}까지"
    hour = due.hour % 12 or 12
    if not english:
        minute = f" {due.minute}분" if due.minute else ""
        return f"{day} {'오전' if due.hour < 12 else '오후'} {hour}시{minute}까지"
    minute = f":{due.minute:02d}" if due.minute else ""
    clock = f"{hour}{minute} {'AM' if due.hour < 12 else 'PM'}"
    return f"by {clock} {day}" if ahead in (0, 1) else f"by {clock} on {day}"


def _zone(at: datetime) -> str:
    offset = at.strftime("%z")
    utc = (
        "UTC"
        if offset[1:5] == "0000"
        else f"UTC{offset[0]}{int(offset[1:3])}"
        + (f":{offset[3:5]}" if offset[3:5] != "00" else "")
    )
    name = at.strftime("%Z")
    if utc == "UTC+9" and not (name.isalpha() and name != "KST"):
        return "Korea time, UTC+9" if turn_lang.get() == "en" else "한국 시간, UTC+9"
    return f"{name}, {utc}" if name.isalpha() and name != "UTC" and utc != "UTC" else utc


def when_rows(starts: Any, ends: Any) -> list[dict[str, Any]]:
    """날짜 and 시간 for one day, 시작 and 끝 when the event runs into another day."""
    start, end = _instant(starts), _instant(ends)
    if start is None or end is None or start.date() != end.date() or _zone(start) != _zone(end):
        return [
            _said(label, _moment(value))
            for label, value in (("시작", starts), ("끝", ends))
            if value is not None
        ]
    gap = " – " if turn_lang.get() == "en" else " ~ "
    return [
        _said("날짜", _day(start)),
        _said("시간", f"{_clock(start)}{gap}{_clock(end)} ({_zone(start)})"),
    ]


def _moment(value: Any) -> str:
    at = _instant(value)
    return str(value) if at is None else f"{_day(at)} {_clock(at)} ({_zone(at)})"


async def _record(db: DB, sql: str, key: UUID | str, user_id: UUID | str | None) -> Any:
    return await db.q().fetchrow(sql, key, UUID(str(user_id)))


async def _named(db: DB, user_id: UUID | str | None, field: str, value: Any) -> list[dict[str, Any]]:
    label, sql = _NAMES[field]
    key: UUID | str
    try:
        key = UUID(str(value))
    except ValueError:
        if field != "file_id":
            return [_said(label, value)]
        sql, key = _DRIVE_FILE, str(value)
    try:
        row = await _record(db, sql, key, user_id)
        name = "" if row is None else str(row["name"] or "").strip()
    except Exception:
        logging.getLogger(__name__).warning("card name failed: %s", field, exc_info=True)
        return [{"label": label, "value": UNKNOWN}]
    if row is None:
        raise MissingItem(field)
    if (read := card_read.get()) is not None:
        read[field] = str(row["name"] or "")
    if not name:
        return [{"label": label, "value": UNKNOWN}]
    rows = [_said(label, name)]
    if field == "event_id":
        rows += when_rows(row["starts_at"], row["ends_at"])
    return rows


async def _field_rows(tool: str, field: str, value: Any, db: DB, user_id: UUID | str | None) -> list[dict[str, Any]]:
    label = _TOOL_LABELS.get((tool, field)) or LABELS.get(field, field)
    if field in _NAMES:
        return await _named(db, user_id, field, value)
    if field in _LISTS:
        return [row for one in value for row in await _named(db, user_id, _LISTS[field], one)]
    if field == "fields" and isinstance(value, dict):
        return [_said(str(name), text) for name, text in value.items()]
    if field in _TIMES:
        return [_said(label, _moment(value))]
    if field in _CHOICES:
        return [
            {"label": label, "value": VALUES[str(value)]}
            if str(value) in VALUES
            else _said(label, value)
        ]
    if isinstance(value, bool):
        return [{"label": label, "value": "예" if value else "아니요"}]
    if isinstance(value, list):
        return [_said(label, ", ".join(str(item) for item in value))]
    return [_said(label, value)]


async def _calendar_row(db: DB, user_id: UUID | str | None) -> dict[str, Any]:
    """The account an event goes to, as the last sync named it."""
    try:
        name = await db.q().fetchval(_CALENDAR_NAME, UUID(str(user_id)))
    except Exception:
        logging.getLogger(__name__).warning("card calendar name failed", exc_info=True)
        name = None
    return _said("캘린더", name) if name else {"label": "캘린더", "value": CALENDAR}


async def argument_rows(tool: str, args: dict[str, Any], db: DB, user_id: UUID | str | None) -> list[dict[str, Any]]:
    """One row per argument, in the order of the tool's own fields."""
    given = {
        _snake(key): value
        for key, value in args.items()
        if value is not None and value != "" and value != [] and _snake(key) not in INTERNAL
    }
    rows: list[dict[str, Any]] = []
    starts, ends = given.pop("starts_at", None), given.pop("ends_at", None)
    timed = starts is not None or ends is not None
    for field, value in given.items():
        rows += await _field_rows(tool, field, value, db, user_id)
        if timed and field == "title":
            rows += when_rows(starts, ends)
            timed = False
    if timed:
        rows += when_rows(starts, ends)
    if tool == "create_google_event":
        rows.append(await _calendar_row(db, user_id))
    return rows + [{"label": label, "value": value} for label, value in _FIXED.get(tool, ())]


async def card_rows(
    tool: str,
    args: dict[str, Any],
    db: DB,
    user_id: UUID | str | None,
    own: Callable[[], Awaitable[list[Any] | None]] | None = None,
) -> list[dict[str, Any]]:
    """The tool's own rows, else its arguments. A failed or empty hook never leaves a card bare.
    Raises MissingItem when the call is about a record the user does not have."""
    if own is not None:
        try:
            rows = await own()
        except Exception:
            logging.getLogger(__name__).warning("card rows failed: %s", tool, exc_info=True)
            rows = None
        if rows:
            return rows
    return await argument_rows(tool, args, db, user_id)
