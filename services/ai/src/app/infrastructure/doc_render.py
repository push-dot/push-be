from __future__ import annotations

import io
import logging
import zipfile
from typing import Any
from xml.sax.saxutils import escape


def tiptap_to_lines(doc: dict[str, Any]) -> list[str]:
    lines: list[str] = []
    for node in doc.get("content", []):
        _node_lines(node, lines)
    return lines


def _text(node: dict[str, Any]) -> str:
    if node.get("type") == "text":
        return node.get("text", "")
    return "".join(_text(c) for c in node.get("content", []))


def _node_lines(node: dict[str, Any], out: list[str], prefix: str = "") -> None:
    t = node.get("type")
    if t == "heading":
        level = node.get("attrs", {}).get("level", 2)
        out.append("#" * min(level, 3) + " " + _text(node))
    elif t == "paragraph":
        out.append(prefix + _text(node))
    elif t == "bulletList":
        for item in node.get("content", []):
            _node_lines(item, out, "- ")
    elif t == "orderedList":
        for i, item in enumerate(node.get("content", []), 1):
            _node_lines(item, out, f"{i}. ")
    elif t == "listItem":
        for c in node.get("content", []):
            _node_lines(c, out, prefix)
    elif t in ("blockquote",):
        for c in node.get("content", []):
            _node_lines(c, out, "> ")
    elif t == "horizontalRule":
        out.append("—" * 20)
    elif t == "hardBreak":
        out.append("")
    else:
        text = _text(node)
        if text:
            out.append(prefix + text)


_JOB_CATEGORIES = {
    "dev": "개발", "data": "데이터", "design": "디자인", "plan": "기획",
    "marketing": "마케팅", "sales": "영업", "hr": "인사", "ops": "경영지원"}
_JOB_CATEGORIES_EN = {
    "dev": "Engineering", "data": "Data", "design": "Design", "plan": "Product",
    "marketing": "Marketing", "sales": "Sales", "hr": "HR", "ops": "Operations"}
_CAREER_STATUSES = {
    "satisfied": "만족", "seeking": "이직/구직중", "feedback": "프로필 피드백"}
_CAREER_STATUSES_EN = {
    "satisfied": "Satisfied", "seeking": "Open to work", "feedback": "Profile feedback"}
_MONTHS_EN = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def _month(value: object, lang: str = "ko") -> str:
    year, _, rest = str(value or "").partition("-")
    month = rest[:2]
    if not year.isdigit() or not month.isdigit():
        return str(value or "")
    number = int(month)
    if lang == "en":
        if 1 <= number <= 12:
            return f"{_MONTHS_EN[number - 1]} {year}"
        return str(value or "")
    return f"{year}년 {number}월"


def profile_lines(profile: dict[str, Any], lang: str = "ko") -> list[str]:
    """The hub profile as the profile screen shows it: header, 소개, 경력, 기술 스택."""
    english = lang == "en"
    categories = _JOB_CATEGORIES_EN if english else _JOB_CATEGORIES
    statuses = _CAREER_STATUSES_EN if english else _CAREER_STATUSES
    lines = [f"# {profile['display_name']}"]
    if profile.get("headline"):
        lines.append(profile["headline"])
    tenure = profile.get("tenure_years")
    if english:
        years = None if tenure is None else (
            "New grad" if tenure == 0 else "1 year" if tenure == 1 else f"{tenure} years")
    else:
        years = None if tenure is None else "신입" if tenure == 0 else f"{tenure}년차"
    badges = [
        categories.get(profile.get("job_category") or ""),
        years,
        statuses.get(profile.get("career_status") or "")]
    if any(badges):
        lines.append(" · ".join(b for b in badges if b))
    about, experience, skills = (
        ("About", "Experience", "Skills") if english else ("소개", "경력", "기술 스택"))
    present = "Present" if english else "현재"
    if profile.get("intro"):
        lines += ["", "## " + about, profile["intro"]]
    careers = profile.get("careers") or []
    if careers:
        lines += ["", "## " + experience]
        for c in careers:
            period = (
                f"{_month(c.get('startedOn'), lang)} – {_month(c.get('endedOn'), lang) or present}")
            lines += [f"{c.get('company', '')} · {c.get('role', '')}", period]
            if c.get("description"):
                lines.append(c["description"])
    if profile.get("skills"):
        lines += ["", "## " + skills, ", ".join(profile["skills"])]
    return lines


def render_pdf(md_lines: list[str], template: str | None = None,
               photo_bytes: bytes | None = None) -> bytes:
    from app.domain.entities import stored_document_template
    from app.infrastructure.resume_workspace import md_to_pdf

    lines = list(md_lines)
    if template:
        lines.append(stored_document_template(template))
    buf = io.BytesIO()
    md_to_pdf("\n".join(lines), buf)
    data = buf.getvalue()
    if not photo_bytes:
        return data
    try:
        stamped = _stamp_photo(data, photo_bytes)
    except Exception as exc:
        logging.getLogger(__name__).warning("photo left off a PDF: %s", type(exc).__name__)
        return data
    return stamped if stamped is not None else data


def _stamp_photo(pdf: bytes, photo: bytes) -> bytes | None:
    from pypdf import PdfReader, PdfWriter
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas

    overlay = io.BytesIO()
    sheet = canvas.Canvas(overlay, pagesize=A4)
    sheet.drawImage(ImageReader(io.BytesIO(photo)), 500, 760, 40, 40,
                    mask="auto", preserveAspectRatio=True)
    sheet.save()
    overlay.seek(0)
    base = PdfReader(io.BytesIO(pdf))
    stamp = PdfReader(overlay)
    if not base.pages:
        return None
    writer = PdfWriter()
    writer.append(base)
    writer.pages[0].merge_page(stamp.pages[0])
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def render_docx(md_lines: list[str]) -> bytes:
    body = "".join(_docx_paragraph(line) for line in md_lines)
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org'
        '/wordprocessingml/2006/main">'
        f"<w:body>{body}</w:body></w:document>")
    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org'
        '/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.'
        'openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" ContentType="application/'
        'vnd.openxmlformats-officedocument.wordprocessingml.document.'
        'main+xml"/></Types>')
    rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org'
        '/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org'
        '/officeDocument/2006/relationships/officeDocument" '
        'Target="word/document.xml"/></Relationships>')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", content_types)
        z.writestr("_rels/.rels", rels)
        z.writestr("word/document.xml", document)
    return buf.getvalue()


def _docx_paragraph(line: str) -> str:
    style = ""
    text = line
    if line.startswith("### "):
        style = "Heading3"
        text = line[4:]
    elif line.startswith("## "):
        style = "Heading2"
        text = line[3:]
    elif line.startswith("# "):
        style = "Heading1"
        text = line[2:]
    if not text:
        return "<w:p/>"
    ppr = (f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>'
           if style else "")
    return (f"<w:p>{ppr}<w:r><w:t xml:space=\"preserve\">"
            f"{escape(text)}</w:t></w:r></w:p>")
