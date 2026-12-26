"""The outside services a user connected. Tools of the others are not offered: they could only fail."""

from __future__ import annotations

import logging
from collections.abc import Iterable
from typing import TYPE_CHECKING
from uuid import UUID

from app.domain.app_screens import SCREENS

if TYPE_CHECKING:
    from app.db import DB

# The name the user knows, and the tools.
_SERVICES = {
    "gmail": ("Gmail", {"gmail_search", "gmail_read"}),
    "calendar": ("Google 캘린더",
                 {"search_calendar_events", "find_free_slots", "create_google_event", "watch_calendar"}),
    "drive": ("Google Drive", {"drive_list_files", "drive_import_file"}),
    "notion": ("Notion", {"notion_list_pages", "notion_import_page"}),
    "github": ("GitHub", {"github_list_files", "github_read_file"}),
}

# A connection that must be renewed still counts: its tools say so to the user.
_CONNECTED = """SELECT
  EXISTS (SELECT 1 FROM google_integrations WHERE user_id = $1
          AND scopes ? 'https://www.googleapis.com/auth/gmail.readonly') AS gmail,
  EXISTS (SELECT 1 FROM google_integrations WHERE user_id = $1
          AND scopes ? 'https://www.googleapis.com/auth/calendar.events.owned') AS calendar,
  EXISTS (SELECT 1 FROM google_drive_connections WHERE user_id = $1) AS drive,
  EXISTS (SELECT 1 FROM notion_connections WHERE user_id = $1) AS notion,
  EXISTS (SELECT 1 FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL) AS github"""


async def unconnected(db: DB, user_id: UUID | str | None) -> list[str]:
    """The services this user has not connected. A failed read hides nothing."""
    try:
        row = await db.q().fetchrow(_CONNECTED, UUID(str(user_id)))
        return [] if row is None else [name for name in _SERVICES if not row[name]]
    except Exception as exc:
        logging.getLogger(__name__).warning("connections not read: %s", type(exc).__name__)
        return []


def hidden_tools(services: Iterable[str] | None) -> set[str]:
    return {tool for name in services or () for tool in _SERVICES[name][1]}


def unconnected_note(services: Iterable[str] | None, enabled: Iterable[str]) -> str | None:
    """What the model says when asked about one of them. `enabled`: the tools this server has."""
    names = [_SERVICES[name][0] for name in services or () if _SERVICES[name][1] & set(enabled)]
    if not names:
        return None
    return (f"아직 연결하지 않은 서비스: {', '.join(names)}. 이 서비스의 파일이나 일정을 달라고 하면 "
            f"{SCREENS['connections'].ko}에서 먼저 연결해 달라고 해요.")
