"""The time zone of one chat turn: the user's own under the AI transfer notice 2.1, else Korean time."""
from __future__ import annotations

import logging
from contextvars import ContextVar
from typing import TYPE_CHECKING, Any
from uuid import UUID
from zoneinfo import ZoneInfo

if TYPE_CHECKING:
    from app.db import DB

SEOUL = ZoneInfo("Asia/Seoul")
turn_zone: ContextVar[ZoneInfo] = ContextVar("turn_zone", default=SEOUL)


async def zone_of_user(db: DB | None, user_id: Any) -> ZoneInfo:
    if db is None or not user_id:
        return SEOUL
    try:
        name = await db.q().fetchval("SELECT time_zone_of($1)", UUID(str(user_id)))
        return SEOUL if name in (None, SEOUL.key) else ZoneInfo(str(name))
    except Exception as exc:
        logging.getLogger(__name__).warning("time zone not read: %s", type(exc).__name__)
        return SEOUL
