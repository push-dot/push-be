"""What an uploaded PDF holds: whether its text can be read, and whether a page is a picture of text."""

from __future__ import annotations

import json
import sys
import unicodedata
from typing import Any, Final

# A page with fewer readable characters than this may be a scan.
MIN_PAGE_CHARS: Final = 20
# Text of one PDF, bounded for the answer; more than this is refused as unreadable.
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
                raise ValueError("the PDF holds too much text")
            scanned = scanned or _is_scan(page, text)
            page.close()
        return {"text": "\n".join(parts), "scannedPage": scanned}
    finally:
        pdf.close()


async def check_pdf(data: bytes) -> dict[str, Any]:
    """readable, scannedPage, residentNumber and, only with such a number, the masked text. A PDF that cannot be
    opened in time is not readable."""
    # Imported here: the child runs this file as a script and has no app package.
    from app.domain.resident_number import mask_resident_numbers
    from app.ingest.pdf_text import run_child
    from app.ingest.text_quality import READABLE, assess_text_quality

    try:
        found = json.loads(await run_child(__file__, data))
    except ValueError:
        return {"readable": False, "scannedPage": False, "residentNumber": False, "text": None}
    masked = mask_resident_numbers(found["text"])
    number = masked != found["text"]
    return {"readable": assess_text_quality(masked) == READABLE, "scannedPage": found["scannedPage"],
            "residentNumber": number, "text": masked if number else None}


def _child_main(cpu_seconds: int) -> None:
    import resource

    resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds))
    if sys.platform == "linux":  # macOS does not enforce RLIMIT_AS
        resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
    # ensure_ascii: a lone surrogate from a broken font stays valid JSON.
    sys.stdout.buffer.write(json.dumps(inspect_pdf(sys.stdin.buffer.read())).encode())


if __name__ == "__main__":
    _child_main(int(sys.argv[1]))
