"""What a turn gives a document flow to work from: its posting, pages, links and files.

Both ways into the flow read it here: the quick start (runtime) and start_document (the tool).
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import unicodedata
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

from app.harness.personal.resume.subject import _DOCUMENT, own_material, turn_links
from app.harness.reply_lang import named_document_language
from app.ingest.web_page import fetch_page_text
from app.rag.readers import DOCX

if TYPE_CHECKING:
    from app.db import DB

_POSTING_TEXT_CAP = 6000
_PAGES_PER_TURN = 2
def posting_link(posting_id: object) -> str:
    """The posting's page in Push's web app for people: the link apply_link gives."""
    origin = os.environ.get("PERSONAL_WEB_ORIGIN") or "https://push.devcyjoon.tech"
    return f"{origin.rstrip('/')}/postings/{posting_id}"


_PUSH_POSTING = re.compile(
    r"https?://(?:(?:personal|company)\.)?push\.devcyjoon\.tech/postings/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})"
    r"/?(?:[?#].*)?",
    re.IGNORECASE,
)

_POSTING = (
    "SELECT id, company, title, description, requirements, preferred, source_url "
    "FROM job_postings WHERE id = $1"
)
# A link is anyone's to paste, so it reads only what the person may see: a draft is its company's.
_LINKED_POSTING = (
    _POSTING + " AND (COALESCE(to_jsonb(job_postings)->>'status', 'OPEN') <> 'DRAFT' "
    "OR EXISTS (SELECT 1 FROM company_members m "
    "WHERE m.company_id = job_postings.company_id AND m.user_id = $2))"
)
# The one résumé file a person uploaded, when there is exactly one; the same file twice is one.
# Readable and allowed by the same database checks as an attached file (source_text).
_UPLOADED_RESUMES = (
    "SELECT DISTINCT ON (sha256) id FROM sources WHERE user_id = $1 AND origin = 'UPLOAD' "
    "AND doc_kind = 'RESUME' AND connection_consented(user_id, origin) "
    "AND (mime_type = 'application/pdf' OR mime_type = $2 OR mime_type LIKE 'text/%') "
    "AND source_unread_reason(user_id, mime_type, text_quality, COALESCE(ocr_text, '')) IS NULL "
    "ORDER BY sha256, created_at DESC LIMIT 2"
)
# The files of the library a flow can read, newest first: the same checks as an attached file.
_LIBRARY_FILES = (
    "SELECT id, file_name FROM sources WHERE user_id = $1 AND origin IN ('UPLOAD', 'AI') "
    "AND connection_consented(user_id, origin) "
    "AND (mime_type = 'application/pdf' OR mime_type = $2 OR mime_type LIKE 'text/%' "
    "OR COALESCE(ocr_text, '') <> '') "
    "AND source_unread_reason(user_id, mime_type, text_quality, COALESCE(ocr_text, '')) IS NULL "
    "ORDER BY created_at DESC, id DESC LIMIT 200"
)


def _json_list(raw: object) -> list[Any]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return []
    return raw if isinstance(raw, list) else []


def _posting_of(row: Any) -> dict[str, Any]:
    posting = {
        "id": str(row["id"]),
        "company": row["company"],
        "title": row["title"],
        "description": (row["description"] or "")[:_POSTING_TEXT_CAP],
        "requirements": _json_list(row["requirements"]),
        "preferred": _json_list(row["preferred"]),
    }
    if row["source_url"]:
        posting["url"] = row["source_url"]
    return {"postingId": posting["id"], "posting": posting}


async def _posting_row(db: DB | None, sql: str, *args: object) -> Any:
    if db is None:
        return None
    try:
        return await db.q().fetchrow(sql, *args)
    except Exception:
        logging.getLogger(__name__).warning("posting read failed", exc_info=True)
        return None


async def _linked_postings(db: DB | None, user_id: object, urls: list[str]) -> dict[str, dict[str, Any]]:
    """The links that name a posting of Push that exists, read from the database."""
    found: dict[str, dict[str, Any]] = {}
    for url in urls:
        match = _PUSH_POSTING.fullmatch(url.strip())
        if not match:
            continue
        try:
            owner = UUID(str(user_id))
        except ValueError:
            continue
        row = await _posting_row(db, _LINKED_POSTING, UUID(match[1]), owner)
        if row:
            found[url] = _posting_of(row)
    return found


async def _pages(urls: list[str], read: dict[str, str], fetch: Callable[..., Awaitable[Any]]) -> dict[str, str]:
    """Each link's page. One this turn already read is not read again."""
    wanted = [url for url in urls if url not in read]
    bodies = await asyncio.gather(*(fetch(url) for url in wanted), return_exceptions=True)
    got = dict(zip(wanted, bodies, strict=True))
    pages = {}
    for url in urls:
        body = read.get(url, got.get(url))
        if isinstance(body, BaseException):
            logging.getLogger(__name__).warning("page prefetch failed", exc_info=body)
            # Keep the link so the resume flow knows a posting was given but could not be read.
            body = ""
        pages[url] = cast("str", body)
    return pages


async def turn_material(
    db: DB | None, payload: dict[str, Any], posting_id: object = None, read: dict[str, str] | None = None,
    fetch: Callable[..., Awaitable[Any]] | None = None,
) -> dict[str, Any]:
    """The flow inputs of one turn. `read` is the pages the turn has read already, by link."""
    raw = payload.get("context")
    context = raw if isinstance(raw, dict) else {}
    links = turn_links(payload)
    # GitHub links go to the GitHub step, so they never take one of the turn's page reads.
    github = [url for url in links if own_material(url)]
    others = [url for url in links if not own_material(url)]
    linked = await _linked_postings(db, payload.get("user_id"), others)
    others = [url for url in others if url not in linked]

    posting: dict[str, Any] = {}
    wanted = posting_id or context.get("postingId")
    if wanted:
        row = None
        try:
            row = await _posting_row(db, _POSTING, UUID(str(wanted)))
        except ValueError:
            logging.getLogger(__name__).warning("posting id not readable")
        posting = _posting_of(row) if row else {"postingId": str(wanted)}
    elif linked:
        posting = next(iter(linked.values()))

    pages = await _pages(others[:_PAGES_PER_TURN], read or {}, fetch or fetch_page_text)
    # A second posting of Push is a page of the turn, from the same read.
    for url, other in linked.items():
        if other["postingId"] != posting.get("postingId"):
            text = other["posting"]
            pages[url] = "\n".join(
                str(text[key]) for key in ("company", "title", "description") if text[key]
            )
    incoming: dict[str, Any] = {
        "pages": pages,
        "attachments": [str(item) for item in context.get("evidenceIds") or []],
        **posting,
    }
    if context.get("documentId"):
        incoming["documentId"] = str(context["documentId"])
    if github:
        incoming["github"] = github
    # Links past the prefetched ones stay openable: the flow's open_page reads them on demand.
    if others[_PAGES_PER_TURN:]:
        incoming["links"] = others[_PAGES_PER_TURN:]
    named = named_document_language(str(payload.get("text") or ""))
    if named:
        incoming["document_language"] = named
    return incoming


async def uploaded_resume(db: DB | None, user_id: object) -> list[str]:
    """The id of the person's one uploaded résumé file, else nothing: with two, the flow asks."""
    if db is None:
        return []
    try:
        rows = await db.q().fetch(_UPLOADED_RESUMES, UUID(str(user_id)), DOCX)
        return [str(rows[0]["id"])] if len(rows) == 1 else []
    except Exception:
        logging.getLogger(__name__).warning("uploaded resume not read", exc_info=True)
        return []


async def library_files(db: DB | None, user_id: object) -> list[tuple[str, str]] | None:
    """(id, file name) of the files a flow can read, or None when they could not be looked up."""
    if db is None:
        return None
    try:
        rows = await db.q().fetch(_LIBRARY_FILES, UUID(str(user_id)), DOCX)
        return [(str(row["id"]), str(row["file_name"] or "")) for row in rows]
    except Exception:
        logging.getLogger(__name__).warning("library not read", exc_info=True)
        return None


def _letters(text: str) -> int:
    return sum(char.isalnum() for char in text)


def named_files(text: str, files: list[tuple[str, str]]) -> list[str]:
    """The ids of the files whose exact name stands in the text. Without its ending a name counts only
    when it says more than the kind of document: "이력서" alone is a word, not the file 이력서.pdf."""
    names: list[tuple[str, str]] = []
    for file_id, raw in files:
        name = unicodedata.normalize("NFC", raw).casefold().strip()
        stem = name.rsplit(".", 1)[0].strip()
        if name:
            names.append((name, file_id))
        if stem != name and _letters(stem) >= 4 and _letters(_DOCUMENT.sub("", stem)) >= 2:
            names.append((stem, file_id))
    said = unicodedata.normalize("NFC", text).casefold()
    found: list[str] = []
    # Longest first, and a name that was found is taken out: "보고서 2" must not find "보고서" as well.
    for name, file_id in sorted(names, key=lambda item: -len(item[0])):
        said, hits = re.subn(
            rf"(?<![0-9a-z가-힣_\-/.]){re.escape(name)}(?![0-9a-z_\-]|\.[0-9a-z])", "\n", said)
        if hits and file_id not in found:
            found.append(file_id)
    return found
