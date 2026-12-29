from __future__ import annotations

import hashlib
import io
import logging
from typing import TYPE_CHECKING, Any
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from app.harness.personal.resume.drafts import draft_text
from app.harness.source_text import read_source_text
from app.harness.sources import note, stamp_created_by
from app.harness.status import job_of
from app.infrastructure import files
from app.infrastructure.doc_render import tiptap_to_lines

if TYPE_CHECKING:
    from app.db import DB
    from app.domain.services.document import DocumentService

_TITLE = "Push 프로필"
_SOURCE_SQL = (
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, "
    "created_at, page_count, origin, created_by_bot_id, object_key) "
    "VALUES ($1,$2,$3,$4,$5,$6,$7,'STORED',now(),$8,'AI',"
    "(SELECT bot_id FROM conversations WHERE id = $9),$10) ON CONFLICT (id) DO NOTHING"
)


def _saved_id(state: dict[str, Any], step: str) -> UUID | None:
    """The row one save of one job writes, so a run after a stop finds it. Each step of a job has its own."""
    job = job_of(state)
    return uuid5(NAMESPACE_URL, f"{job}:{step}:{state.get('draft_version')}") if job else None


async def load_document_markdown(db: DB | None, state: dict[str, Any]) -> str:
    inputs: Any = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    raw = inputs.get("documentId")
    if not raw or db is None:
        return ""
    try:
        user_id = UUID(str(state.get("user_id") or ""))
        doc_id = UUID(str(raw))
    except (TypeError, ValueError):
        return ""
    try:
        row = await db.q().fetchrow(
            "SELECT v.content FROM documents d "
            "JOIN document_versions v ON v.id = COALESCE(d.latest_version_id, d.finalized_version_id) "
            "WHERE d.id = $1 AND d.user_id = $2 AND d.status <> 'ARCHIVED'",
            doc_id,
            user_id,
        )
    except Exception as exc:
        logging.getLogger(__name__).warning("profile document not read: %s", type(exc).__name__)
        return ""
    if not row:
        return ""
    try:
        content = row["content"]
    except (KeyError, TypeError):
        return ""
    if not isinstance(content, dict):
        return ""
    try:
        return "\n".join(line for line in tiptap_to_lines(content) if line).strip()
    except (AttributeError, TypeError):
        return ""


async def load_profile_resume(db: DB | None, user_id: object) -> tuple[str, str]:
    """(file name, text) of the resume pinned on the user's default profile, or ("", "")."""
    if db is None:
        return "", ""
    owner = _uuid(user_id)
    if owner is None:
        return "", ""
    try:
        row = await db.q().fetchrow(
            "SELECT resume_source_id FROM profiles WHERE user_id = $1", owner
        )
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "profile resume source not read: %s", type(exc).__name__)
        return "", ""
    try:
        source_id = row["resume_source_id"] if row else None
    except (KeyError, IndexError, TypeError):
        return "", ""
    if not source_id:
        return "", ""
    try:
        found = await read_source_text(db, owner, source_id)
    except Exception as exc:
        logging.getLogger(__name__).warning("profile resume file not read: %s", type(exc).__name__)
        return "", ""
    if not found or found.get("error"):
        return "", ""
    return str(found.get("title") or ""), str(found.get("text") or "")


def _clean(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def _size_label(size: int) -> str:
    if size < 1_000_000:
        return f"{max(1, round(size / 1000))}KB"
    return f"{size / 1_000_000:.1f}MB"


def _pdf_bytes(text: str, template: str | None) -> bytes:
    from app.infrastructure.resume_workspace import md_to_pdf

    buf = io.BytesIO()
    md_to_pdf(text, buf, template)
    return buf.getvalue()


def _page_count(pdf: bytes) -> int:
    from pypdf import PdfReader

    try:
        count = len(PdfReader(io.BytesIO(pdf)).pages)
    except Exception:
        return 1
    return count or 1


def _row_text(row: Any, key: str) -> str:
    try:
        return _clean(row[key])
    except (KeyError, IndexError, TypeError):
        return ""


_UPLOADED_FILE_SQL = "SELECT file_name, mime_type FROM sources WHERE id = $1 AND user_id = $2"
_RESUME_MIME = ("pdf", "word", "officedocument")
_RESUME_SUFFIX = (".pdf", ".docx", ".doc")


def _uuid(value: object) -> UUID | None:
    try:
        return UUID(str(value))
    except (TypeError, ValueError, AttributeError):
        return None


def _uploaded_resume(name: str, mime: str) -> bool:
    lowered = mime.lower()
    if any(token in lowered for token in _RESUME_MIME):
        return True
    return name.lower().endswith(_RESUME_SUFFIX)


def _uploaded_ids(inputs: dict[str, Any]) -> list[UUID]:
    found: list[UUID] = []
    seen: set[UUID] = set()
    for item in inputs.get("attachments") or []:
        if not isinstance(item, str):
            continue
        parsed = _uuid(item)
        if parsed is None or parsed in seen:
            continue
        seen.add(parsed)
        found.append(parsed)
    parsed = _uuid(inputs.get("documentId"))
    if parsed is not None and parsed not in seen:
        found.append(parsed)
    return found


async def _source_file(db: DB, source_id: UUID, user_id: UUID) -> Any:
    try:
        return await db.q().fetchrow(_UPLOADED_FILE_SQL, source_id, user_id)
    except Exception:
        logging.getLogger(__name__).warning("source lookup failed", exc_info=True)
        raise


async def resolve_uploaded_source(db: DB | None, state: dict[str, Any]) -> dict[str, Any]:
    inputs: Any = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    if inputs.get("sourceLookup") == "done":
        return {}
    label = _clean(inputs.get("fileName") or inputs.get("file_name"))
    if inputs.get("source") == "external" and label:
        return {}
    ids = _uploaded_ids(inputs)
    if not ids:
        return {}
    user_id = _uuid(state.get("user_id"))
    nxt = dict(inputs)
    if db is None or user_id is None:
        nxt["sourceLookup"] = "done"
        return {"inputs": nxt}
    for source_id in ids:
        try:
            row = await _source_file(db, source_id, user_id)
        except Exception:
            return {}
        if not row:
            continue
        name = _row_text(row, "file_name")
        if not _uploaded_resume(name, _row_text(row, "mime_type")):
            continue
        nxt["source"] = "external"
        if name:
            nxt["fileName"] = name
        break
    nxt["sourceLookup"] = "done"
    return {"inputs": nxt}


async def profile_card_names(db: DB | None, state: dict[str, Any]) -> tuple[str, str]:
    inputs: Any = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    name = _clean(inputs.get("name") or inputs.get("displayName"))
    headline = _clean(inputs.get("headline") or inputs.get("role"))
    if (name and headline) or db is None:
        return name, headline
    try:
        user_id = UUID(str(state.get("user_id") or ""))
    except (TypeError, ValueError):
        return name, headline
    try:
        row = await db.q().fetchrow(
            "SELECT u.display_name, p.headline FROM users u "
            "LEFT JOIN profiles p ON p.user_id = u.id WHERE u.id = $1",
            user_id,
        )
    except Exception:
        return name, headline
    if not row:
        return name, headline
    return name or _row_text(row, "display_name"), headline or _row_text(row, "headline")


async def _insert_source(db: DB | None, state: dict[str, Any], file_name: str, pdf: bytes, pages: int) -> bool:
    if db is None:
        return False
    try:
        user_id = UUID(str(state.get("user_id") or ""))
    except (TypeError, ValueError):
        return False
    mine = _saved_id(state, f"resume-source:{file_name}")
    source_id = mine or uuid4()
    try:
        if mine and await db.q().fetchrow("SELECT 1 FROM sources WHERE id = $1 AND user_id = $2", source_id, user_id):
            note("file", str(source_id), file_name)
            return True
    except Exception:
        logging.getLogger(__name__).warning("source lookup failed", exc_info=True)
        return False
    # The PDF goes to R2 and the row keeps only its key; without R2 config put_object raises.
    key = files.source_key(user_id, source_id)
    try:
        await files.put_object(key, pdf, "application/pdf")
        await db.q().execute(
            _SOURCE_SQL,
            source_id,
            user_id,
            file_name,
            "application/pdf",
            len(pdf),
            hashlib.sha256(pdf).hexdigest(),
            f"db://sources/{source_id}",
            pages,
            _uuid(state.get("conversation_id")),
            key,
        )
    except Exception:
        logging.getLogger(__name__).warning("source insert failed", exc_info=True)
        try:
            await files.delete_object(key)
        except Exception:
            logging.getLogger(__name__).warning("source object cleanup failed", exc_info=True)
        return False
    note("file", str(source_id), file_name)
    return True


def _document_title(file_name: str) -> str:
    if file_name.lower().endswith(".pdf"):
        stem = file_name[:-4].strip()
        return stem or file_name
    return file_name


async def save_edited_file(db: DB | None, state: dict[str, Any], file_name: str) -> dict[str, Any]:
    text = draft_text(state.get("drafts"))
    if not text:
        return {"documentId": "", "fileName": file_name, "pageLine": "", "stored": False}
    pdf = _pdf_bytes(text, state.get("template"))
    pages = _page_count(pdf)
    document_id = await save_profile_document(state, _document_title(file_name))
    stored = await _insert_source(db, state, file_name, pdf, pages)
    return {
        "documentId": document_id,
        "fileName": file_name,
        "pageLine": f"A4 {pages}쪽 · {_size_label(len(pdf))}",
        "stored": stored,
    }


async def _draft_document(document_svc: DocumentService, user_id: UUID, known: object) -> Any:
    """The draft's existing HUB_PROFILE document, so present adds a version instead of a second document."""
    try:
        doc = await document_svc.get(user_id, UUID(str(known)))
    except Exception:
        return None
    if doc.kind != "HUB_PROFILE" or doc.status == "ARCHIVED":
        return None
    return doc


async def _holds(document_svc: DocumentService, user_id: UUID, doc: Any, content: dict[str, Any]) -> bool:
    """Whether the latest version already is this content."""
    if not doc.latest_version_id:
        return False
    version = await document_svc.get_version(user_id, doc.id, doc.latest_version_id)
    return bool(version.content == content)


async def save_profile_document(state: dict[str, Any], title: str | None = None) -> str:
    from app.domain.ui_text import in_lang, text_lang
    from app.harness.binding import bound_services
    from app.harness.reply_lang import turn_lang
    from app.infrastructure.resume_workspace import md_to_doc

    svc = bound_services.get()
    document_svc = getattr(svc, "document_svc", None) if svc else None
    if document_svc is None:
        return ""
    try:
        user_id = UUID(str(state.get("user_id") or ""))
    except (TypeError, ValueError):
        return ""
    label = title or in_lang(_TITLE, turn_lang.get())
    text = draft_text(state.get("drafts"))
    if not text and not title:
        return ""
    text = text or label
    content, blocks = md_to_doc(text)
    template = state.get("template") or "CLASSIC"
    # The service cannot rename the craft document, so a titled save always gets its own.
    known = None if title else state.get("profile_document_id")
    doc = await _draft_document(document_svc, user_id, known)
    try:
        if doc is None:
            mine = _saved_id(state, f"resume-document:{title or ''}")
            doc = await _draft_document(document_svc, user_id, mine) if mine else None
            if doc is not None and await _holds(document_svc, user_id, doc, content):
                state["profile_unsaved"] = False
                return str(doc.id)
            if doc is None:
                doc = await document_svc.create(
                    user_id, None, label, "HUB_PROFILE", template, text_lang(text), mine)
            await stamp_created_by(getattr(svc, "db", None), doc.id, state.get("conversation_id"))
        await document_svc.create_version(
            user_id, doc.id, doc.revision, content, blocks, "resume flow")
        state["profile_unsaved"] = False
    except Exception as exc:
        logging.getLogger(__name__).warning("profile document not saved: %s", type(exc).__name__)
        # The caller must not say it was saved. Keep the new document's id so a retry adds a version.
        state["profile_unsaved"] = True
        return str(doc.id) if doc is not None else ""
    return str(doc.id)
