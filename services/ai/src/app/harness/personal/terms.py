"""Whether terms 1.4 apply to a user. What they describe is on only when its switch is on and they do.
The same rule as services/code-api/src/terms.ts; db/tests/terms-1-4-cases.json holds both to it."""

from __future__ import annotations

import logging
import os
import re
from collections.abc import Iterable, Mapping
from datetime import UTC, date, datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any
from uuid import UUID

if TYPE_CHECKING:
    from app.db import DB

_NOTICE = timedelta(days=30)
_KST = timezone(timedelta(hours=9))

# The services terms 1.4 describe that the Bot has tools for: the name the user knows, and the tools.
_SERVICES = (
    ("Google 캘린더", {"search_calendar_events", "find_free_slots", "create_google_event", "watch_calendar"}),
    ("Google Drive", {"drive_list_files", "drive_import_file"}),
    ("Notion", {"notion_list_pages", "notion_import_page"}),
    ("GitHub 저장소 읽기", {"github_list_files", "github_read_file"}),
    ("Code", {"open_code_session"}),
    ("할 일 목록과 정해진 시간에 확인하기", {"list_tasks", "upsert_task", "suggest", "offer_check"}),
)


def _newer_or_same(version: str | None) -> bool:
    if not isinstance(version, str) or not re.fullmatch(r"[0-9]{1,4}\.[0-9]{1,4}", version):
        return False
    return tuple(int(part) for part in version.split(".")) >= (1, 4)


def _effective(published_on: str) -> datetime | None:
    """00:00 KST 30 days after the publish day, or None when the value is unset or not a date."""
    day = published_on.strip()
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day):
        return None
    try:
        start = date.fromisoformat(day) + _NOTICE
    except ValueError:
        return None
    return datetime(start.year, start.month, start.day, tzinfo=_KST)


def apply(version: str | None, env: Mapping[str, str], now: datetime) -> bool:
    """`version`: user_consents.terms_version with age14_at set, None when there is none."""
    if _newer_or_same(version):
        return True
    effective = _effective(env.get("TERMS_1_4_PUBLISHED_ON", ""))
    if effective is None:
        return (env.get("APP_ENV") or "production") == "development"
    return now >= effective


def apply_to_all() -> bool:
    """True when no agreement is needed: the effective day has started, or a development server has no date."""
    return apply(None, os.environ, datetime.now(UTC))


async def terms_apply(db: DB, user_id: UUID | str | None) -> bool:
    """A failed read counts as "do not apply"."""
    if apply_to_all():
        return True
    try:
        version = await db.q().fetchval(
            "SELECT terms_version FROM user_consents WHERE user_id = $1 AND age14_at IS NOT NULL",
            UUID(str(user_id)))
    except Exception as exc:
        logging.getLogger(__name__).warning("terms not read: %s", type(exc).__name__)
        return False
    return apply(version, os.environ, datetime.now(UTC))


def withheld_tools(state: Mapping[str, Any]) -> set[str]:
    """The tools this run's user does not get. A run from a checkpoint without the key has not been asked."""
    if state.get("terms_new") or apply_to_all():
        return set()
    return {tool for _name, tools in _SERVICES for tool in tools}


def withheld_note(state: Mapping[str, Any], enabled: Iterable[str]) -> str | None:
    """What the model says when asked about one of them. `enabled`: the tools this server has switched on."""
    withheld = withheld_tools(state)
    names = [name for name, tools in _SERVICES if tools & withheld & set(enabled)]
    if not names:
        return None
    return (f"이 사용자에게는 아직 열리지 않은 기능: {', '.join(names)}. 위에 할 수 있다고 적혀 있어도 "
            "이 사용자에게는 할 수 없어요. 부탁하면 아직 쓸 수 없는 기능이라고 말해요.")
