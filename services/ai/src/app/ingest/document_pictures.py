"""The pictures of a PDF or DOCX, read by the picture reader: scanned pages and pictures beside text.

Behind PICTURE_READER_FROM. Run as a script this file draws the pictures of a PDF in a child process, so at the top it
imports nothing of the app.
"""
from __future__ import annotations

import asyncio
import base64
import io
import json
import sys
import zipfile
from collections.abc import Iterator
from typing import Any, Final

MAX_SCANNED_PAGES: Final = 5
MAX_DOC_PICTURES: Final = 10
# A picture no larger than this in either direction is a rule or a bullet.
MIN_WIDTH: Final = 100
MIN_HEIGHT: Final = 30
# The reader scales anything larger down to this.
MAX_SIDE: Final = 2400
MAX_MEMBER_BYTES: Final = 10 << 20
MAX_PIXELS: Final = 40_000_000
PAGE_DPI: Final = 150
_DOCX_PICTURES: Final = ("word/media/", "docprops/thumbnail")


def _png(image: Any) -> bytes:
    image.thumbnail((MAX_SIDE, MAX_SIDE))
    out = io.BytesIO()
    image.save(out, "PNG")
    return out.getvalue()


def _large_pictures(page: Any) -> Iterator[tuple[Any, int, int]]:
    """(picture object, width, height) of each picture of a page that is larger than a rule or a bullet."""
    import pypdfium2.raw as pdfium_c

    for found in page.get_objects(filter=(pdfium_c.FPDF_PAGEOBJ_IMAGE,), max_depth=5):
        width, height = found.get_px_size()
        if width > MIN_WIDTH and height > MIN_HEIGHT:
            yield found, width, height


def has_large_picture(data: bytes) -> bool:
    """Without drawing it: for a PDF inside a document, whose pictures nobody reads."""
    import pypdfium2 as pdfium

    pdf = pdfium.PdfDocument(data)
    try:
        return any(next(_large_pictures(page), None) is not None for page in pdf)
    finally:
        pdf.close()


def draw_pdf(data: bytes, scans: list[int]) -> dict[str, Any]:
    """The scanned pages drawn whole, and the pictures of the other pages; `unread` when not all of them are here."""
    import pypdfium2 as pdfium

    pdf = pdfium.PdfDocument(data)
    pages: list[bytes] = []
    pictures: dict[bytes, None] = {}  # a logo on every page is read once
    unread = False
    try:
        for index, page in enumerate(pdf):
            if index in scans:
                pages.append(_png(page.render(scale=PAGE_DPI / 72).to_pil()))
            else:
                for found, width, height in _large_pictures(page):
                    if width * height > MAX_PIXELS or len(pictures) > MAX_DOC_PICTURES:
                        unread = True
                        continue
                    # Drawn at its own size, so that what a soft mask hides or shows is as on the page.
                    scale = min(1.0, MAX_SIDE / max(width, height))
                    found.set_matrix(pdfium.PdfMatrix().scale(width * scale, height * scale))
                    pictures[_png(found.get_bitmap(render=True).to_pil())] = None
            page.close()
    finally:
        pdf.close()
    return _drawn(pages, list(pictures), unread)


def draw_docx(data: bytes) -> dict[str, Any]:
    from PIL import Image

    pictures: dict[bytes, None] = {}
    unread = False
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for member in archive.infolist():
            if member.is_dir() or not member.filename.lower().startswith(_DOCX_PICTURES):
                continue
            if member.file_size > MAX_MEMBER_BYTES or len(pictures) > MAX_DOC_PICTURES:
                unread = True
                continue
            try:
                with Image.open(io.BytesIO(archive.read(member))) as image:
                    if image.width <= MIN_WIDTH or image.height <= MIN_HEIGHT:
                        continue
                    if image.width * image.height > MAX_PIXELS or getattr(image, "n_frames", 1) > 1:
                        unread = True
                        continue
                    pictures[_png(image.convert("RGBA"))] = None
            except Exception:  # a drawing format, or a broken picture: nobody can read it
                unread = True
    return _drawn([], list(pictures), unread)


def _drawn(pages: list[bytes], pictures: list[bytes], unread: bool) -> dict[str, Any]:
    return {"pages": pages, "pictures": pictures[:MAX_DOC_PICTURES],
            "unread": unread or len(pictures) > MAX_DOC_PICTURES}


async def _draw(kind: str, data: bytes, scans: list[int]) -> dict[str, Any]:
    if kind == "docx":
        return await asyncio.to_thread(draw_docx, data)
    from app.ingest.pdf_text import run_child

    found = json.loads(await run_child(__file__, data, ",".join(map(str, scans))))
    return {**found, **{key: [base64.b64decode(item) for item in found[key]] for key in ("pages", "pictures")}}


async def with_pictures(
    kind: str, data: bytes, answer: dict[str, Any], text: str, shown: str, scans: list[int], inside: str = ""
) -> dict[str, Any]:
    """`answer` of the check, with what the pictures hold. `text` is all text of the file, `shown` what a page shows,
    `inside` the text of the files in it, which counts for the number and is never kept.

    A scanned page that is not certain leaves the answer as it was, and the file is refused. A picture beside text
    that is not certain and may be a document, or was not checked, leaves only the text.
    """
    from app.domain.sensitive_numbers import SENSITIVE_KINDS, mask_sensitive_numbers
    from app.ingest.pdf_check import looked_at
    from app.ingest.picture_reader import read_pictures

    if answer["notRead"] or len(scans) > MAX_SCANNED_PAGES or not (scans or shown.strip()):
        return answer
    try:
        drawn = await _draw(kind, data, scans)
    except Exception:  # pictures that cannot be drawn were not checked
        drawn = {"pages": [], "pictures": [], "unread": True}
        if scans:
            return answer
    pages, pictures = drawn["pages"], drawn["pictures"]
    if not (pages or pictures or drawn["unread"]):
        return answer
    reads = await read_pictures(pages + pictures) if pages or pictures else []
    if scans and (reads is None or len(pages) != len(scans) or not all(read.ok for read in reads[: len(pages)])):
        return answer
    # NOTHING_READ is an edge with no line found: not a document.
    holds = (answer["holdsFiles"] or drawn["unread"] or reads is None
             or any(not read.ok and read.why != "NOTHING_READ" for read in reads[len(pages):]))
    certain = [read for read in reads or [] if read.ok]
    extra = "\n".join(read.text for read in certain if read.text)
    full = "\n".join(filter(None, (text, extra)))
    result = looked_at(full, False, "\n".join(filter(None, (shown, extra))), holds, inside)
    if any(read.holds_number for read in certain):
        found = set(result["kinds"]).union(*(read.kinds for read in certain))
        result |= {"residentNumber": True, "kinds": [kind for kind in SENSITIVE_KINDS if kind in found],
                   "text": mask_sensitive_numbers(full)}
    elif scans and result["text"] is None:
        # The file is kept whole; this is the only text its scanned pages have.
        result["scanText"] = full
    return result


def _child_main(cpu_seconds: int, scans: list[int]) -> None:
    import resource

    resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds))
    if sys.platform == "linux":  # macOS does not enforce RLIMIT_AS
        resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
    found = draw_pdf(sys.stdin.buffer.read(), scans)
    for key in ("pages", "pictures"):
        found[key] = [base64.b64encode(item).decode() for item in found[key]]
    sys.stdout.buffer.write(json.dumps(found).encode())


if __name__ == "__main__":
    _child_main(int(sys.argv[1]), [int(part) for part in sys.argv[2].split(",") if part])
