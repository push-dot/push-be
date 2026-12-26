"""What an uploaded PDF holds: whether its text can be read, and whether a page is a picture of text."""

from __future__ import annotations

import json
import sys
import unicodedata
from typing import Any, Final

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
        return {"text": "\n".join(parts), "scannedPage": scanned}
    finally:
        pdf.close()


def not_read(reason: str) -> dict[str, Any]:
    return {"readable": False, "scannedPage": False, "residentNumber": False, "text": None, "notRead": reason}


def looked_at(text: str, scanned_page: bool, shown: str | None = None) -> dict[str, Any]:
    """The answer about a file that was read whole."""
    from app.domain.resident_number import mask_resident_numbers
    from app.ingest.text_quality import READABLE, assess_text_quality

    masked = mask_resident_numbers(text)
    number = masked != text
    read = masked if shown is None else mask_resident_numbers(shown)
    return {"readable": assess_text_quality(read) == READABLE, "scannedPage": scanned_page,
            "residentNumber": number, "text": masked if number else None, "notRead": None}


async def check_pdf(data: bytes) -> dict[str, Any]:
    """readable, scannedPage, residentNumber and, only with such a number, the masked text. notRead says why a PDF
    was not read whole: LOCKED_OR_DAMAGED or TOO_LONG."""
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
    return looked_at(found["text"], found["scannedPage"])


def _child_main(cpu_seconds: int) -> None:
    import resource

    resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds))
    if sys.platform == "linux":  # macOS does not enforce RLIMIT_AS
        resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
    # ensure_ascii: a lone surrogate from a broken font stays valid JSON.
    sys.stdout.buffer.write(json.dumps(inspect_pdf(sys.stdin.buffer.read())).encode())


if __name__ == "__main__":
    _child_main(int(sys.argv[1]))
