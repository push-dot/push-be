"""The files inside a DOCX or a PDF, one level deep. Their text is only looked through for numbers, never kept."""

from __future__ import annotations

import io
import json
import re
import sys
import zipfile
from pathlib import Path
from typing import Final

MAX_FILES: Final = 20
# All files inside together, with the parts of those that are archives.
MAX_UNPACKED: Final = 20 << 20

_MAIN_PARTS: Final = frozenset({"word/document.xml", "xl/workbook.xml", "ppt/presentation.xml"})
_OLE: Final = b"\xd0\xcf\x11\xe0"
# Text that carries further files in it.
_CARRIERS: Final = ("{\\rtf", "base64")


class _Inside:
    """What was read so far. A file that could not be read sets `unread`."""

    def __init__(self) -> None:
        self.texts: list[str] = []
        self.unread = False
        self.files = 0
        self.left = MAX_UNPACKED
        self.chars = 0

    def take(self, size: int) -> bool:
        if size > self.left:
            return False
        self.left -= size
        return True

    def add(self, content: bytes | None) -> None:
        from app.ingest.pdf_check import MAX_TEXT_CHARS

        self.files += 1
        if content is None or self.files > MAX_FILES or not self.take(len(content)):
            self.unread = True
            return
        try:
            text = self._text_of(content)
        except Exception:  # A broken file raises many kinds; all of them mean that nobody has read it.
            text = None
        if text is None or self.chars + len(text) > MAX_TEXT_CHARS:
            self.unread = True
            return
        self.chars += len(text)
        self.texts.append(text)

    def _text_of(self, content: bytes) -> str | None:
        """By its bytes, whatever it is called. None: not read."""
        if content.startswith(b"%PDF"):
            return self._pdf_text(content)
        if content.startswith(b"PK\x03\x04"):
            return self._office_text(content)
        return None if content.startswith(_OLE) else _plain_text(content)

    def _pdf_text(self, content: bytes) -> str | None:
        from app.ingest.document_pictures import has_large_picture
        from app.ingest.pdf_check import inspect_pdf
        from app.ingest.text_quality import READABLE, assess_text_quality

        found = inspect_pdf(content)
        # A page that is a picture is read by nobody here.
        if found.get("tooLong") or found["scannedPage"] or assess_text_quality(found["text"]) != READABLE:
            return None
        # Nobody reads the pictures of a file inside.
        self.unread = self.unread or found["holdsFiles"] or has_large_picture(content)
        return f"{found['text']}\n{found['other']}"

    def _office_text(self, content: bytes) -> str | None:
        from app.rag.readers import docx_hidden_and_other_text, docx_holds_files, docx_text

        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            names = set(archive.namelist())
            size = sum(info.file_size for info in archive.infolist() if info.filename.endswith((".xml", ".rels")))
        if not names & _MAIN_PARTS or not self.take(size):
            return None
        shown, other = docx_hidden_and_other_text(content)
        body = docx_text(content) if "word/document.xml" in names else ""
        text = f"{body}\n{shown}\n{other}".strip()
        # Nobody reads the pictures of a file inside.
        self.unread = self.unread or docx_holds_files(content) or any("/media/" in name for name in names)
        return text or None


def _plain_text(content: bytes) -> str | None:
    """A .txt, .csv, .xml or .json. None: not text."""
    from app.ingest.pdf_check import _xml_text

    encoding = "utf-16" if content.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
    try:
        text = content.decode(encoding)
    except UnicodeDecodeError:
        return None
    if re.search(r"[\x00-\x08\x0e-\x1f]", text) or any(mark in text for mark in _CARRIERS):
        return None
    return "\n".join(_xml_text(content)) if text.lstrip().startswith("<") else text


def inside_text(data: bytes) -> dict[str, object]:
    """{"unread": whether some file inside was not read, "text": the text of those that were}."""
    inside = _Inside()
    if data.startswith(b"%PDF"):
        from pypdf import PdfReader

        from app.ingest.pdf_check import attached_files, unpacked

        for _names, stream in attached_files(PdfReader(io.BytesIO(data))):
            inside.add(None if stream is None else unpacked(stream, inside.left))
    else:
        from app.rag.readers import held_parts

        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            for info in held_parts(archive):
                # An ActiveX control is no document; the size is checked before the part is unpacked.
                skip = "/activex/" in info.filename.lower() or info.file_size > inside.left
                inside.add(None if skip else archive.read(info))
    return {"unread": inside.unread, "text": "\n".join(inside.texts)}


async def read_inside(data: bytes) -> tuple[bool, str]:
    """(unread, text) of a file that has files inside. It runs in a child, so time and memory are capped."""
    from app.ingest.pdf_text import run_child

    try:
        found = json.loads(await run_child(__file__, data))
    except ValueError:
        return True, ""
    return found["unread"], found["text"]


def _child_main(cpu_seconds: int) -> None:
    import resource

    resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds))
    if sys.platform == "linux":  # macOS does not enforce RLIMIT_AS
        resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
    sys.path.append(str(Path(__file__).resolve().parents[2]))
    sys.stdout.buffer.write(json.dumps(inside_text(sys.stdin.buffer.read())).encode())


if __name__ == "__main__":
    _child_main(int(sys.argv[1]))
