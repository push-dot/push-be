from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any
from uuid import UUID

from app.domain.sensitive_numbers import mask_sensitive_numbers
from app.infrastructure.files import stored_bytes
from app.ingest.pdf_text import read_pdf_text
from app.ingest.text_quality import UNREADABLE, assess_text_quality
from app.rag.readers import DOCX, docx_text

if TYPE_CHECKING:
    from app.db import DB

# Per-document and total caps for text injected into a plain chat turn. One place, so the runtime
# and the resume flow cannot drift apart.
SOURCE_TEXT_PER_DOCUMENT_CAP = 8_000
SOURCE_TEXT_TOTAL_CAP = 20_000
SOURCE_TEXT_TRUNCATED = "\n…(길이 제한으로 잘림)"
UNREADABLE_NOTE = (
    "This file could not be read: it is damaged or holds no text. Tell the user so in one plain sentence, ask for "
    "another file or the text itself, and never show an error code. Answer the rest of the message.")

_NOTICE = "Tell the user that you did not read this file because they have not confirmed the notice about sending data abroad; the app shows the notice next to the file. Answer the rest of the message."
# What the Bot says about a scan that was not read. The codes are source_unread_reason() in SQL.
UNREAD_NOTES = {
    "CONSENT_REQUIRED": _NOTICE,
    "AI_TRANSFER_UPDATE_REQUIRED": _NOTICE,
    "TRY_AGAIN": "Tell the user that the text of this file could not be read right now and that they can try again in a moment. The file is kept. Answer the rest of the message.",
}


def _uuid(value: object) -> UUID | None:
    try:
        return UUID(str(value))
    except (TypeError, ValueError, AttributeError):
        return None


async def read_source_text(db: DB | None, user_id: UUID | str | None, source_id: UUID | str | None) -> dict[str, Any] | None:
    """A stored source's text, or None when the id is not one of the user's sources.

    Readable: {"title", "text"}. A source that exists but cannot be read: {"error"}. A scan names why it was not
    read yet: CONSENT_REQUIRED, AI_TRANSFER_UPDATE_REQUIRED or TRY_AGAIN, with a note on what to tell the user.
    Extraction is per call on purpose: no extracted-text cache.
    """
    if db is None:
        return None
    owner = _uuid(user_id)
    source = _uuid(source_id)
    if owner is None or source is None:
        return None
    row = await db.q().fetchrow(
        "SELECT file_name, mime_type, object_key, "
        "COALESCE(to_jsonb(sources)->>'ocr_text','') AS ocr_text, "
        "source_unread_reason(user_id, mime_type, text_quality, ocr_text) AS unread "
        "FROM sources WHERE id = $1 AND user_id = $2 AND connection_consented(user_id, origin)",
        source,
        owner,
    )
    if row is None:
        return None
    try:
        name = row["file_name"] or ""
        mime = row["mime_type"] or ""
    except (KeyError, IndexError, TypeError):
        return None
    content = await stored_bytes(row)
    try:
        ocr_text = row["ocr_text"] or ""
    except (KeyError, IndexError):
        ocr_text = ""
    if ocr_text:
        return {"title": name, "text": str(ocr_text)}
    if mime == "application/pdf":
        try:
            text = await read_pdf_text(content)
        except Exception:
            return {"error": "UNREADABLE_SOURCE"}
    elif mime == DOCX:
        try:
            text = mask_sensitive_numbers(await asyncio.to_thread(docx_text, content))
        except Exception:
            return {"error": "UNREADABLE_SOURCE"}
    elif mime.startswith("text/") or name.lower().endswith((".txt", ".md", ".markdown")):
        text = mask_sensitive_numbers(content.decode("utf-8", errors="replace"))
    else:
        return {"error": "UNSUPPORTED_TYPE"}
    if assess_text_quality(text) == UNREADABLE:
        reason = row["unread"] or "UNREADABLE_SOURCE"
        note = UNREAD_NOTES.get(reason)
        return {"error": reason, **({"note": note} if note else {})}
    return {"title": name, "text": text}
