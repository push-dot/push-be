from __future__ import annotations

from typing import Any
from uuid import UUID

_REASONS = (
    "SELECT id, source_unread_reason(user_id, mime_type, text_quality, ocr_text) AS reason "
    "FROM sources WHERE id = ANY($1::uuid[])"
)


async def add_unread_reasons(q: Any, messages: list[dict[str, Any]]) -> None:
    """Puts unreadReason on each attached file whose text is not read, as it is now.

    CONSENT_REQUIRED, AI_TRANSFER_UPDATE_REQUIRED, TRY_AGAIN or UNREADABLE_SOURCE. Read again on every call, so the
    reason goes away once the file is read.
    """
    files = [item for message in messages for item in message.get("attachments") or []
             if isinstance(item, dict) and item.get("kind") == "file" and item.get("id")]
    if not files:
        return
    rows = await q.fetch(_REASONS, [UUID(str(item["id"])) for item in files])
    reasons = {str(row["id"]): row["reason"] for row in rows}
    for item in files:
        reason = reasons.get(str(item["id"]))
        if reason:
            item["unreadReason"] = reason
