import asyncio
import io
import json
import logging
import zipfile
from typing import Any, Final
from uuid import UUID
from xml.etree import ElementTree

from app.domain.resident_number import mask_resident_numbers
from app.infrastructure.files import stored_bytes
from app.ingest.pdf_text import read_pdf_raw
from app.ingest.text_quality import assess_text_quality

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
# Uncompressed cap: a 20 MB upload can otherwise inflate to gigabytes (zip bomb).
MAX_DOCX_XML: Final = 10 << 20


def docx_text(data: bytes) -> str:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        info = archive.getinfo("word/document.xml")
        if info.file_size > MAX_DOCX_XML:
            raise ValueError("docx body is too large")
        # zipfile never inflates past the declared size (a forged one fails the CRC).
        body = archive.read(info)
    # Word writes no DOCTYPE, and only a DOCTYPE can declare entities.
    if b"<!DOCTYPE" in body.replace(b"\0", b""):
        raise ValueError("docx body declares a document type")
    root = ElementTree.fromstring(body)
    return "\n".join(
        "".join(t.text or "" for t in p.iter(_W + "t")) for p in root.iter(_W + "p")).strip()


async def read_source(query: Any, source_id: UUID) -> dict[str, Any] | None:
    """The source's masked text. resident_number: the stored original holds one and must go."""
    row = await query.fetchrow(
        "SELECT id, user_id, mime_type, file_name, path, object_key, "
        "COALESCE(to_jsonb(sources)->>'ocr_text','') AS ocr_text "
        "FROM sources WHERE id = $1", source_id)
    if row is None:
        return None
    try:
        ocr_text = row["ocr_text"] or ""
    except (KeyError, IndexError):
        ocr_text = ""
    if ocr_text:
        return {"user_id": row["user_id"], "text": str(ocr_text),
                "text_quality": assess_text_quality(str(ocr_text))}
    mime = row["mime_type"]
    data = await stored_bytes(row)
    try:
        if mime == "application/pdf":
            raw = await read_pdf_raw(data)
        elif mime == DOCX:
            raw = await asyncio.to_thread(docx_text, data)
        else:
            raw = data.decode("utf-8", errors="replace")
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "source not readable for search: %s", type(exc).__name__)
        raw = ""
    text = mask_resident_numbers(raw)
    return {"user_id": row["user_id"], "text": text,
            "text_quality": assess_text_quality(text), "resident_number": text != raw}


async def read_posting(query: Any, posting_id: UUID) -> dict[str, Any] | None:
    row = await query.fetchrow(
        "SELECT id, company_id, title, description, requirements FROM job_postings WHERE id = $1", posting_id)
    if row is None:
        return None
    requirements = row["requirements"] or []
    if isinstance(requirements, str):
        requirements = [requirements]
    text = "\n".join([row["title"] or "", row["description"] or "", *map(str, requirements)])
    return {"company_id": row["company_id"], "text": text}


def _text_list(value: Any) -> list[str]:
    if value in (None, ""):
        return []
    if isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, list):
        return []
    return [str(item) for item in value]


def _blocks_text(blocks: Any) -> str:
    parsed = json.loads(blocks) if isinstance(blocks, str) and blocks else blocks
    if not isinstance(parsed, list):
        return ""
    return "\n".join(
        str(block.get("text") or "") for block in parsed if isinstance(block, dict))


async def read_evidence(query: Any, evidence_id: UUID) -> dict[str, Any] | None:
    row = await query.fetchrow(
        "SELECT id, user_id, title, source_text FROM career_evidence "
        "WHERE id = $1 AND archived = false",
        evidence_id)
    if row is None:
        return None
    text = "\n".join([row["title"] or "", row["source_text"] or ""]).strip()
    return {"user_id": row["user_id"], "text": text}


async def read_document(query: Any, document_id: UUID) -> dict[str, Any] | None:
    row = await query.fetchrow(
        "SELECT d.id, d.user_id, d.title, v.blocks FROM documents d "
        "JOIN document_versions v ON v.id = COALESCE(d.finalized_version_id, d.latest_version_id) "
        "WHERE d.id = $1 AND d.status <> 'ARCHIVED'",
        document_id)
    if row is None:
        return None
    text = "\n".join([row["title"] or "", _blocks_text(row["blocks"])]).strip()
    return {"user_id": row["user_id"], "text": text}


async def read_job(query: Any, job_id: UUID) -> dict[str, Any] | None:
    row = await query.fetchrow(
        "SELECT id, user_id, company, title, source_text, requirements FROM jobs "
        "WHERE id = $1 AND archived = false",
        job_id)
    if row is None:
        return None
    text = "\n".join([
        row["company"] or "", row["title"] or "", row["source_text"] or "",
        *_text_list(row["requirements"]),
    ]).strip()
    return {"user_id": row["user_id"], "text": text}

