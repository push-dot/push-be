"""What an uploaded DOCX holds, in every part of it that has text. The answer has the shape of the PDF check."""

from __future__ import annotations

import asyncio
from typing import Any

from app.ingest.document_pictures import with_pictures
from app.ingest.inside import read_inside
from app.ingest.pdf_check import looked_at, not_read
from app.ingest.picture_reader import picture_reader_on
from app.rag.readers import DocxTooLarge, docx_hidden_and_other_text, docx_holds_files, docx_text


def _read(data: bytes) -> tuple[str, str, bool]:
    """(all text, body first; the text a page shows; whether a file is inside)."""
    # The other parts first: they hold the size cap over all parts together.
    shown, other = docx_hidden_and_other_text(data)
    body = docx_text(data)
    return f"{body}\n{shown}\n{other}".strip(), f"{body}\n{shown}", docx_holds_files(data)


async def check_docx(data: bytes) -> dict[str, Any]:
    try:
        text, shown, has_files = await asyncio.to_thread(_read, data)
    except DocxTooLarge:
        return not_read("TOO_LONG")
    except Exception:  # A broken archive or XML raises many kinds; none of them may pass the file on.
        return not_read("LOCKED_OR_DAMAGED")
    # File properties alone do not make a file readable: a DOCX of pictures has them too.
    unread, inside = await read_inside(data) if has_files else (False, "")
    answer = looked_at(text, False, shown, unread, inside)
    return await with_pictures("docx", data, answer, text, shown, [], inside) if picture_reader_on() else answer
