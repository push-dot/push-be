import asyncio
import io
import json
import logging
import re
import zipfile
from typing import Any, Final
from urllib.parse import unquote
from uuid import UUID
from xml.etree import ElementTree

from app.domain.sensitive_numbers import mask_sensitive
from app.infrastructure.files import stored_bytes
from app.ingest.pdf_check import pdf_holds_files
from app.ingest.pdf_text import read_pdf_raw
from app.ingest.text_quality import assess_text_quality

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
# Uncompressed cap: a 20 MB upload can otherwise inflate to gigabytes (zip bomb).
MAX_DOCX_XML: Final = 10 << 20


class DocxTooLarge(ValueError):
    pass


# Parts of a DOCX that hold no text of the person.
_NO_TEXT_PART: Final = re.compile(r"word/(styles|settings|websettings|fonttable|numbering|theme/|fonts/)")
_RUN_TAGS: Final = frozenset({"t", "delText", "instrText"})
# Attributes that hold text: a simple field code and the description of a picture or a text box.
_TEXT_ATTRIBUTES: Final = frozenset({"instr", "descr", "title"})
# Elements whose text is a drawing measure.
_MEASURES: Final = frozenset({"posOffset", "align", "pctWidth", "pctHeight", "pctPosHOffset", "pctPosVOffset"})


def _part_root(archive: zipfile.ZipFile, info: zipfile.ZipInfo) -> ElementTree.Element:
    # zipfile never inflates past the declared size (a forged one fails the CRC).
    xml = archive.read(info)
    # Word writes no DOCTYPE, and only a DOCTYPE can declare entities.
    if b"<!DOCTYPE" in xml.replace(b"\0", b""):
        raise ValueError("a docx part declares a document type")
    return ElementTree.fromstring(xml)


def _joined(paragraph: ElementTree.Element, *tags: str) -> str:
    wanted = {_W + tag for tag in tags}
    return "".join(node.text or "" for node in paragraph.iter() if node.tag in wanted)


def _local(name: str) -> str:
    return name.rsplit("}", 1)[-1]


def docx_text(data: bytes) -> str:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        info = archive.getinfo("word/document.xml")
        if info.file_size > MAX_DOCX_XML:
            raise DocxTooLarge("docx body is too large")
        root = _part_root(archive, info)
    return "\n".join(_joined(p, "t") for p in root.iter(_W + "p")).strip()


# Parts that are files of their own. Printer settings are the printer's, not a file of the person.
_HELD_PART: Final = re.compile(r"^word/(embeddings|activex)/|\.(bin|xlsx|docx|pptx|pdf)$", re.IGNORECASE)
_PRINTER_PART: Final = re.compile(r"(^|/)printersettings\d*\.bin$", re.IGNORECASE)


def docx_holds_files(data: bytes) -> bool:
    """A file inside the document, which nobody reads."""
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return any(_HELD_PART.search(name) and not _PRINTER_PART.search(name) and not name.endswith("/")
                   for name in archive.namelist())


def _holds_text(name: str) -> bool:
    lower = name.lower()
    if lower.endswith(".rels"):
        return True
    return (lower.startswith(("word/", "docprops/", "customxml/")) and lower.endswith(".xml")
            and not _NO_TEXT_PART.match(lower))


def _whole_part_text(name: str, root: ElementTree.Element) -> list[str] | None:
    """The text of a part that has no runs: where a link leads, and everything in the custom XML of an application."""
    if name.lower().endswith(".rels"):
        return [unquote(node.get("Target", "")) for node in root.iter()]
    if not name.lower().startswith("customxml/"):
        return None
    return [value.strip() for node in root.iter() for value in (node.text, node.tail, *node.attrib.values()) if value]


def docx_hidden_and_other_text(data: bytes) -> tuple[str, str]:
    """What docx_text leaves in the file, as (the text a page shows, everything else). Every XML part below word/,
    docProps/ and customXml/ that can hold text of the person and every link target is read, and the size cap holds
    for all of them together."""
    shown: list[str] = []
    other: list[str] = []
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        body = archive.getinfo("word/document.xml")
        rest = sorted((i for i in archive.infolist() if i.filename != body.filename and _holds_text(i.filename)),
                      key=lambda i: i.filename)
        if sum(info.file_size for info in (body, *rest)) > MAX_DOCX_XML:
            raise DocxTooLarge("docx text is too large")
        for info in (body, *rest):
            root = _part_root(archive, info)
            whole = _whole_part_text(info.filename, root)
            if whole is not None:
                other.extend(whole)
                continue
            for node in root.iter():
                tag = _local(node.tag)
                if tag == "p":
                    # Text boxes, drawings and formulas name their paragraphs and runs the same way.
                    runs = [n for n in node.iter() if _local(n.tag) in _RUN_TAGS and n.text]
                    visible = "".join(n.text or "" for n in runs if _local(n.tag) == "t")
                    if info.filename != body.filename or node.tag != _W + "p":
                        shown.append(visible)
                    if any(_local(n.tag) == "delText" for n in runs):
                        # As it read before the change, so a number with one deleted digit is whole.
                        other.append("".join(n.text or "" for n in runs if _local(n.tag) != "instrText"))
                    other.append("".join(n.text or "" for n in runs if _local(n.tag) == "instrText"))
                elif tag not in _RUN_TAGS and tag not in _MEASURES and node.text and node.text.strip():
                    other.append(node.text)
                other.extend(value for key, value in node.attrib.items() if _local(key) in _TEXT_ATTRIBUTES)
    return "\n".join(line for line in shown if line).strip(), "\n".join(line for line in other if line).strip()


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
    holds_files = False
    try:
        if mime == "application/pdf":
            raw = await read_pdf_raw(data)
            holds_files = await pdf_holds_files(data)
        elif mime == DOCX:
            raw = await asyncio.to_thread(docx_text, data)
            holds_files = await asyncio.to_thread(docx_holds_files, data)
        else:
            raw = data.decode("utf-8", errors="replace")
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "source not readable for search: %s", type(exc).__name__)
        raw = ""
    text, kinds = mask_sensitive(raw)
    return {"user_id": row["user_id"], "text": text,
            "text_quality": assess_text_quality(text), "resident_number": text != raw, "kinds": kinds,
            "holds_files": holds_files}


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

