from __future__ import annotations

import io
import re
from pathlib import Path
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any
from uuid import UUID

if TYPE_CHECKING:
    from app.db import DB
    from app.domain.entities import Block

_DOC_KINDS = (("career_statement", "CAREER_STATEMENT", "경력기술서"),
              ("cover_letter", "COVER_LETTER", "자기소개서"),
              ("portfolio", "PORTFOLIO", "포트폴리오"),
              ("resume", "RESUME", "이력서"))
_EN_LABELS = {
    "CAREER_STATEMENT": "Career statement",
    "COVER_LETTER": "Cover letter",
    "PORTFOLIO": "Portfolio",
    "RESUME": "Resume",
}
_DOC_FILE = re.compile(r"^0[345]_.+\.md$")


def _kind_of(name: str) -> tuple[str, str]:
    low = name.lower()
    for key, kind, label in _DOC_KINDS:
        if key in low:
            return kind, label
    return "RESUME", "이력서"


def md_to_doc(md: str) -> tuple[dict[str, Any], list[Block]]:
    from app.domain.entities import Block
    nodes: list[dict[str, Any]]
    nodes, blocks, i = [], [], 0

    def add(kind: str, extra: dict[str, int], txt: str) -> None:
        nonlocal i
        i += 1
        bid = "block-" + str(i)
        nodes.append({"type": kind, "attrs": {"blockId": bid, **extra},
                      "content": [{"type": "text", "text": txt}]})
        blocks.append(Block(id=bid, text=txt))

    for raw in md.splitlines():
        s = raw.rstrip()
        if not s:
            continue
        h = re.match(r"^(#{1,4})\s+(.*)", s)
        li = re.match(r"^\s*[-*]\s+(.*)", s)
        if h:
            add("heading", {"level": len(h.group(1))}, h.group(2))
        elif li:
            add("paragraph", {}, "• " + li.group(1))
        else:
            add("paragraph", {}, s)
    if not nodes:
        add("paragraph", {}, "")
    return {"type": "doc", "content": nodes}, blocks


async def read_artifact(db: DB, conversation_id: UUID, name: str) -> str:
    row = await db.q().fetchrow(
        "SELECT body FROM workspace_files WHERE conversation_id=$1 AND name=$2",
        conversation_id, name)
    if row is None or row["body"] is None:
        return ""
    return row["body"]


def md_to_pdf(md: str, out: io.BytesIO | str | Path, template: str | None = None) -> None:
    if template:
        from app.domain.entities.documents import stored_document_template
        md = f"{md.rstrip()}\n{stored_document_template(template)}"
    try:
        _md_to_pdf_reportlab(md, out)
    except Exception:
        _md_to_pdf_plain(md, out)


def _md_to_pdf_reportlab(md: str, out: io.BytesIO | str | Path) -> None:
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.units import mm
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont
    from reportlab.pdfgen import canvas

    pdfmetrics.registerFont(UnicodeCIDFont("HYGothic-Medium"))
    c = canvas.Canvas(out if hasattr(out, "write") else str(out),
                      pagesize=A4)
    _width, height = A4
    margin, y = 20 * mm, height - 20 * mm
    max_chars = 42

    def flush_line(line: str, size: int, gap: float) -> None:
        nonlocal y
        for i in range(0, max(len(line), 1), max_chars):
            if y < margin:
                c.showPage()
                y = height - margin
                c.setFont("HYGothic-Medium", size)
            c.setFont("HYGothic-Medium", size)
            c.drawString(margin, y, line[i:i + max_chars])
            y -= size * 1.4 * gap

    for raw in md.splitlines():
        line = raw.rstrip()
        if line.startswith("### "):
            flush_line(line[4:], 13, 1.4)
        elif line.startswith("## "):
            flush_line(line[3:], 15, 1.5)
        elif line.startswith("# "):
            flush_line(line[2:], 19, 1.8)
        elif line.startswith("- ") or line.startswith("* "):
            flush_line("• " + line[2:], 10, 1.2)
        elif not line:
            y -= 6
        else:
            flush_line(line, 10, 1.2)
    c.save()


def _md_to_pdf_plain(md: str, out: io.BytesIO | str | Path) -> None:
    """CID PDF using the same HYGothic-Medium face ReportLab references.

    The font is not embedded (Workers have no CJK font files). Viewers that
    ship a Korean substitute, including Acrobat, still render the text.
    """
    width, height = 595, 842
    margin, size, leading = 56, 11, 16
    max_chars = 42
    pages: list[list[tuple[str, int, int]]] = [[]]
    y = height - margin

    def add(line: str, sz: int) -> None:
        nonlocal y
        text = line or " "
        for i in range(0, max(len(text), 1), max_chars):
            if y < margin:
                pages.append([])
                y = height - margin
            pages[-1].append((text[i:i + max_chars], sz, y))
            y -= leading

    for raw in md.splitlines():
        line = raw.rstrip()
        if line.startswith("### "):
            add(line[4:], 13)
        elif line.startswith("## "):
            add(line[3:], 15)
        elif line.startswith("# "):
            add(line[2:], 18)
        elif line.startswith("- ") or line.startswith("* "):
            add("• " + line[2:], size)
        elif not line:
            y -= 8
        else:
            add(line, size)
    if not pages[-1]:
        pages[-1].append(("", size, height - margin))

    objects: list[bytes] = []

    def add_obj(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    font_desc = add_obj(
        b"<< /Type /FontDescriptor /FontName /HYGothic-Medium /Flags 4 "
        b"/FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 "
        b"/Descent -120 /CapHeight 700 /StemV 80 >>")
    cid = add_obj(
        f"<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HYGothic-Medium "
        f"/CIDSystemInfo << /Registry (Adobe) /Ordering (Korea1) /Supplement 1 >> "
        f"/FontDescriptor {font_desc} 0 R >>".encode())
    font = add_obj(
        f"<< /Type /Font /Subtype /Type0 /BaseFont /HYGothic-Medium "
        f"/Encoding /UniKS-UCS2-H /DescendantFonts [{cid} 0 R] >>".encode())
    contents = []
    for lines in pages:
        stream = ["BT", f"/F1 {size} Tf"]
        for text, sz, yy in lines:
            hexs = text.encode("utf-16-be").hex().upper()
            stream.append(f"/F1 {sz} Tf 1 0 0 1 {margin} {int(yy)} Tm <{hexs}> Tj")
        stream.append("ET")
        data = "\n".join(stream).encode("latin1", errors="replace")
        contents.append(add_obj(
            f"<< /Length {len(data)} >>\nstream\n".encode() + data + b"\nendstream"))
    kids = []
    for content_id in contents:
        kids.append(add_obj(
            f"<< /Type /Page /Parent {{PAGES}} 0 R /MediaBox [0 0 {width} {height}] "
            f"/Contents {content_id} 0 R /Resources << /Font << /F1 {font} 0 R >> >> >>"
            .encode()))
    kids_ref = " ".join(f"{k} 0 R" for k in kids)
    pages_id = add_obj(
        f"<< /Type /Pages /Count {len(kids)} /Kids [{kids_ref}] >>".encode())
    for k in kids:
        objects[k - 1] = objects[k - 1].replace(b"{PAGES}", str(pages_id).encode())
    catalog = add_obj(f"<< /Type /Catalog /Pages {pages_id} 0 R >>".encode())
    out_buf = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for i, body in enumerate(objects, 1):
        offsets.append(len(out_buf))
        out_buf += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out_buf)
    out_buf += f"xref\n0 {len(objects) + 1}\n".encode()
    out_buf += b"0000000000 65535 f \n"
    for off in offsets[1:]:
        out_buf += f"{off:010d} 00000 n \n".encode()
    out_buf += (
        f"trailer << /Size {len(objects) + 1} /Root {catalog} 0 R >>\n"
        f"startxref\n{xref}\n%%EOF\n").encode()
    data = bytes(out_buf)
    if hasattr(out, "write"):
        out.write(data)
    else:
        from pathlib import Path
        Path(out).write_bytes(data)


async def _sync_documents_db(
    svc: SimpleNamespace, user_id: UUID, conv: SimpleNamespace, saved: list[str], template: str | None = None,
) -> list[dict[str, Any]]:
    import json
    import logging
    raw = await read_artifact(svc.db, conv.id, ".docs.json")
    try:
        mapping = json.loads(raw) if raw else {}
    except Exception:
        mapping = {}
    if not isinstance(mapping, dict):
        mapping = {}
    if getattr(svc, "document_svc", None) is None:
        return []
    from app.domain.ui_text import text_lang
    from app.harness.reply_lang import turn_lang

    docs = svc.document_svc
    changed = False
    synced: list[dict[str, Any]] = []
    english = turn_lang.get() == "en"
    empty = "New document" if english else "생성 문서"
    for name in saved:
        if not _DOC_FILE.match(name):
            continue
        kind, label = _kind_of(name)
        if english:
            label = _EN_LABELS[kind]
        body = await read_artifact(svc.db, conv.id, name)
        content, blocks = md_to_doc(body)
        doc_id = mapping.get(kind)
        try:
            if doc_id:
                doc = await docs.get(user_id, UUID(doc_id))
                if template is not None and hasattr(docs, "set_template"):
                    doc = await docs.set_template(
                        user_id, doc.id, doc.revision, template)
                _, v = await docs.create_version(
                    user_id, doc.id, doc.revision, content, blocks,
                    "chat update " + name)
            else:
                base = (conv.title or "").strip()
                if base in ("", "새 채팅", "New chat"):
                    base = await _company_label_db(svc.db, conv.id) or empty
                title = label if english and base == empty else base + " " + label
                doc = await docs.create(
                    user_id, None, title, kind, template or "CLASSIC", text_lang(body))
                _, v = await docs.create_version(
                    user_id, doc.id, doc.revision, content, blocks,
                    "chat " + name)
                from app.harness.sources import stamp_created_by

                await stamp_created_by(svc.db, doc.id, conv.id)
                mapping[kind] = str(doc.id)
                changed = True
            synced.append({"document_id": doc.id, "version_id": v.id,
                           "title": doc.title})
        except Exception:
            logging.getLogger(__name__).exception("doc sync failed")
    if changed:
        await svc.db.q().execute(
            "INSERT INTO workspace_files (conversation_id, name, body, updated_at) "
            "VALUES ($1,$2,$3,now()) "
            "ON CONFLICT (conversation_id, name) DO UPDATE "
            "SET body=EXCLUDED.body, updated_at=now()",
            conv.id, ".docs.json", json.dumps(mapping))
    return synced


async def _company_label_db(db: DB, conversation_id: UUID) -> str:
    import json
    import logging
    raw = await read_artifact(db, conversation_id, "01_job_analyses.json")
    try:
        data = json.loads(raw) if raw else None
        items = data if isinstance(data, list) else [data]
        for it in items:
            if not isinstance(it, dict):
                continue
            name = (it.get("company") or {}).get("name") or ""
            if name.strip():
                return name.strip()
    except (ValueError, AttributeError, RecursionError) as exc:
        logging.getLogger(__name__).warning("company name not read: %s", type(exc).__name__)
    return ""
