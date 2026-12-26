from pathlib import Path

from app.ingest.pdf_text import extract_pdf_bytes

FIXTURE = Path(__file__).parent / "fixtures" / "resume-hanseoyun-text.pdf"


def test_pdfplumber_extracts_the_korean_qa_pdf_without_pypdf_control_chars():
    text = extract_pdf_bytes(FIXTURE.read_bytes())
    assert "한서윤" in text
    assert "\x01" not in text
