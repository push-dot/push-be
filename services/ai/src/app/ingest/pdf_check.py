"""What an uploaded PDF holds: whether its text can be read, whether a page is a picture of text, and the text that
is in the file but on no page."""

from __future__ import annotations

import contextlib
import io
import json
import sys
import unicodedata
from collections.abc import Iterator
from typing import Any, Final
from urllib.parse import unquote
from xml.etree import ElementTree

# A page with fewer readable characters than this may be a scan.
MIN_PAGE_CHARS: Final = 20
# Text of one PDF, bounded for the answer; a PDF with more is not read whole.
MAX_TEXT_CHARS: Final = 2_000_000


def _readable_chars(text: str) -> int:
    return sum(1 for ch in text if not ch.isspace() and ch != "\ufffd" and unicodedata.category(ch)[0] != "C")


def _shows_something(page: Any) -> bool:
    scale = min(0.5, 1000 / max(page.get_size()))
    low, high = page.render(scale=scale).to_pil().convert("L").getextrema()
    return low != high


def _is_scan(page: Any, text: str) -> bool:
    """Little text next to a picture, or no text at all on a page that is not blank."""
    import pypdfium2.raw as pdfium_c

    readable = _readable_chars(text)
    if readable >= MIN_PAGE_CHARS:
        return False
    if readable and next(page.get_objects(filter=(pdfium_c.FPDF_PAGEOBJ_IMAGE,), max_depth=5), None) is None:
        return False
    return _shows_something(page)


def _dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _at(holder: Any, key: str) -> Any:
    """The resolved value: a PDF dictionary gives the reference itself from get()."""
    return holder[key] if key in holder else None  # noqa: SIM401 - get() does not resolve


def _strings(value: Any) -> Iterator[str]:
    value = value.get_object() if hasattr(value, "get_object") else value
    if isinstance(value, str):
        yield value
    elif isinstance(value, bytes):
        yield value.decode("utf-8", errors="replace")
    elif isinstance(value, list):
        for item in value:
            yield from _strings(item)
    elif hasattr(value, "get_data"):
        yield value.get_data().decode("utf-8", errors="replace")


def _xml_text(xml: bytes) -> Iterator[str]:
    """The text and attribute values of XMP or form XML; the source itself where it cannot be parsed safely."""
    try:
        # Only a DOCTYPE can declare entities, and none of these needs one.
        if b"<!DOCTYPE" in xml.replace(b"\0", b""):
            raise ElementTree.ParseError("declares a document type")
        root = ElementTree.fromstring(xml)
    except ElementTree.ParseError:
        yield xml.decode("utf-8", errors="replace")
        return
    for node in root.iter():
        yield from (part.strip() for part in (node.text, node.tail, *node.attrib.values()) if part and part.strip())


def _field_values(fields: Any) -> Iterator[str]:
    waiting, seen = list(_list(fields)), set()
    while waiting:
        reference = waiting.pop(0)
        key = getattr(reference, "idnum", id(reference))
        if key in seen:
            continue
        seen.add(key)
        field = _dict(reference.get_object())
        for name in ("/T", "/V", "/DV"):
            yield from _strings(_at(field, name))
        waiting.extend(_list(_at(field, "/Kids")))


def _annotation_text(page: Any) -> Iterator[str]:
    for reference in _list(_at(page, "/Annots")):
        note = _dict(reference.get_object())
        for name in ("/Contents", "/T", "/Subj", "/V"):
            yield from _strings(_at(note, name))
        for rich in _strings(_at(note, "/RC")):
            yield from _xml_text(rich.encode())
        for address in _strings(_at(_dict(_at(note, "/A")), "/URI")):
            yield unquote(address)


def _outline_text(root: Any) -> Iterator[str]:
    """The titles of the bookmarks and where they lead."""
    waiting, seen = [_at(_dict(_at(root, "/Outlines")), "/First")], set()
    while waiting:
        item = waiting.pop()
        key = getattr(getattr(item, "indirect_reference", None), "idnum", id(item))
        if not isinstance(item, dict) or key in seen:
            continue
        seen.add(key)
        yield from _strings(_at(item, "/Title"))
        for address in _strings(_at(_dict(_at(item, "/A")), "/URI")):
            yield unquote(address)
        waiting += [_at(item, "/Next"), _at(item, "/First")]


def has_attached_file(data: bytes) -> bool:
    """A file in the name tree, or one pinned to a page. Nobody reads what is in it."""
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(data))
    tree = _dict(_at(_dict(_at(reader.trailer["/Root"], "/Names")), "/EmbeddedFiles"))
    if _list(_at(tree, "/Names")) or _list(_at(tree, "/Kids")):
        return True
    return any(_at(_dict(note.get_object()), "/Subtype") == "/FileAttachment"
               for page in reader.pages for note in _list(_at(page, "/Annots")))


def other_text(data: bytes) -> Iterator[str]:
    """Text of the file that is on no page: properties, XMP, bookmarks, form fields, annotations, names and text of
    embedded files."""
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(data))
    for name, value in (reader.metadata or {}).items():
        if name not in ("/CreationDate", "/ModDate"):
            yield from _strings(value)
    root = reader.trailer["/Root"]
    for holder in (root, *reader.pages):
        metadata = _at(holder, "/Metadata")
        if hasattr(metadata, "get_data"):
            yield from _xml_text(metadata.get_data())
    yield from _outline_text(root)
    form = _dict(_at(root, "/AcroForm"))
    yield from _field_values(_at(form, "/Fields"))
    for packet in _list(_at(form, "/XFA")):
        stream = packet.get_object()
        if hasattr(stream, "get_data"):
            yield from _xml_text(stream.get_data())
    for page in reader.pages:
        yield from _annotation_text(page)
    for name, contents in reader.attachments.items():
        yield name
        for content in contents:
            with contextlib.suppress(UnicodeDecodeError):  # bytes that are not text are read by nobody here
                yield content.decode("utf-8")


def inspect_pdf(data: bytes) -> dict[str, Any]:
    import pypdfium2 as pdfium

    pdf = pdfium.PdfDocument(data)
    try:
        parts: list[str] = []
        size = 0
        scanned = False
        for page in pdf:
            textpage = page.get_textpage()
            text = textpage.get_text_range()
            textpage.close()
            parts.append(text)
            size += len(text)
            if size > MAX_TEXT_CHARS:
                return {"tooLong": True}
            scanned = scanned or _is_scan(page, text)
            page.close()
        other: list[str] = []
        for text in other_text(data):
            if text:
                other.append(text)
                size += len(text)
                if size > MAX_TEXT_CHARS:
                    return {"tooLong": True}
        return {"text": "\n".join(parts), "other": "\n".join(other), "scannedPage": scanned,
                "holdsFiles": has_attached_file(data)}
    finally:
        pdf.close()


def not_read(reason: str) -> dict[str, Any]:
    return {"readable": False, "scannedPage": False, "residentNumber": False, "kinds": [], "holdsFiles": False,
            "text": None, "notRead": reason}


def looked_at(text: str, scanned_page: bool, shown: str | None = None, holds_files: bool = False) -> dict[str, Any]:
    """The answer about a file that was read whole. With a number or a file inside, `text` is what may be kept."""
    from app.domain.sensitive_numbers import mask_sensitive, mask_sensitive_numbers
    from app.ingest.text_quality import READABLE, assess_text_quality

    masked, kinds = mask_sensitive(text)
    number = masked != text
    read = masked if shown is None else mask_sensitive_numbers(shown)
    return {"readable": assess_text_quality(read) == READABLE, "scannedPage": scanned_page,
            "residentNumber": number, "kinds": kinds, "holdsFiles": holds_files,
            "text": masked if number or holds_files else None, "notRead": None}


async def check_pdf(data: bytes) -> dict[str, Any]:
    """readable, scannedPage, residentNumber, holdsFiles and, only with a number or a file, the masked text. notRead
    says why a PDF was not read whole: LOCKED_OR_DAMAGED or TOO_LONG."""
    # Imported here: the child runs this file as a script and has no app package.
    from app.ingest.pdf_text import TooSlow, run_child

    try:
        found = json.loads(await run_child(__file__, data))
    except TooSlow:
        return not_read("TOO_LONG")
    except ValueError:
        return not_read("LOCKED_OR_DAMAGED")
    if found.get("tooLong"):
        return not_read("TOO_LONG")
    # Text on no page counts for the number, not for whether the file can be read.
    text = "\n".join(filter(None, (found["text"], found["other"])))
    return looked_at(text, found["scannedPage"], found["text"], found["holdsFiles"])


async def pdf_holds_files(data: bytes) -> bool:
    """For a PDF that is stored already. One that cannot be read counts as holding none."""
    from app.ingest.pdf_text import run_child

    try:
        return await run_child(__file__, data, "files") == b"1"
    except ValueError:
        return False


def _child_main(cpu_seconds: int, files_only: bool) -> None:
    import resource

    resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds))
    if sys.platform == "linux":  # macOS does not enforce RLIMIT_AS
        resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
    data = sys.stdin.buffer.read()
    if files_only:
        sys.stdout.buffer.write(b"1" if has_attached_file(data) else b"0")
        return
    # ensure_ascii: a lone surrogate from a broken font stays valid JSON.
    sys.stdout.buffer.write(json.dumps(inspect_pdf(data)).encode())


if __name__ == "__main__":
    _child_main(int(sys.argv[1]), sys.argv[2:] == ["files"])
