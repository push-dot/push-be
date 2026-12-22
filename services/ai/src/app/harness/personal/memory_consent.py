"""The memory switch in My. Everything the Bot keeps about a user across threads is written and read only
while it is on: saved memories, topic notes and past turns. Core API: routes/consents.ts."""

import os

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


async def is_on(q, uid, lock: str = "") -> bool:
    return bool(await q.fetchval(
        f"SELECT 1 FROM users u WHERE u.id = $1 AND {switch_on(lock)}", uid))
