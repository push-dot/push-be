"""The memory switch in My. Everything the Bot keeps about a user across threads is written and read only
while it is on: saved memories, topic notes and past turns. Core API: routes/consents.ts."""

from __future__ import annotations

import logging
import os
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

if TYPE_CHECKING:
    from app.db import DB

# The wording that also covers saved memories.
VERSION = "2.0"


def switch_on(lock: str = "") -> str:
    """SQL that holds while the switch of user $1 is on. `lock` makes an opt-out wait for the write."""
    version = f" AND c.conversation_memory_version = '{VERSION}'" if version_required() else ""
    return ("EXISTS (SELECT 1 FROM user_consents c WHERE c.user_id = $1 AND c.conversation_memory"
            f"{version}{lock})")


def version_required() -> bool:
    """True once the app with the new wording is out: an agreement to older wording then counts as off."""
    return os.environ.get("MEMORY_CONSENT_2_REQUIRED") == "true"


async def is_on(q: Any, uid: UUID | str | None, lock: str = "") -> bool:
    return bool(await q.fetchval(
        f"SELECT 1 FROM users u WHERE u.id = $1 AND {switch_on(lock)}", uid))


async def switch_state(db: DB | None, user_id: UUID | str | None) -> bool | None:
    """The switch for the prompt. None when it could not be read: the model is then told nothing."""
    try:
        return await is_on(cast("DB", db).q(), UUID(str(user_id)))
    except Exception as exc:
        logging.getLogger(__name__).warning("memory switch not read: %s", type(exc).__name__)
        return None


def switch_note(on: bool | None) -> str | None:
    """The switch now. An earlier turn may have said otherwise, and the model would repeat that."""
    if on is None:
        return None
    if on:
        return "메모리 스위치: 지금 켜져 있어요. 앞에서 꺼져 있다고 했어도 지금은 저장할 수 있어요."
    return "메모리 스위치: 지금 꺼져 있어요. 앞에서 켜져 있었어도 지금은 저장하지 못해요."
