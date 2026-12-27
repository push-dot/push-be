"""What the upload checks say about a DOCX in every part, and about a file that could not be read whole."""

from __future__ import annotations

import io
import os
import zipfile
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routers.internal import router
from app.ingest import docx_check, pdf_check, pdf_text
from app.ingest.docx_check import check_docx
from app.ingest.pdf_check import check_pdf
from app.rag import readers
from tests.test_pdf_check import NUMBER, TEXT, _pdf

MASKED = "900101-1******"
WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def _run(text: str, tag: str = "t") -> str:
    return f"<w:r><w:{tag}>{text}</w:{tag}></w:r>"


def _part(*paragraphs: str) -> str:
    return f'<w:body xmlns:w="{WORD}">' + "".join(f"<w:p>{p}</w:p>" for p in paragraphs) + "</w:body>"


def _docx(body: str, **parts: str) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", body)
        for name, xml in parts.items():
            archive.writestr(name[1:] if name.startswith("/") else f"word/{name}.xml", xml)
    return out.getvalue()


@pytest.mark.parametrize(("part", "xml"), [
    ("docProps/core.xml", f"<cp xmlns:dc=\"d\"><dc:title>{NUMBER}</dc:title></cp>"),
    ("docProps/app.xml", f"<Properties><Company>{NUMBER}</Company></Properties>"),
    ("docProps/custom.xml", f"<Properties><property><lpwstr>{NUMBER}</lpwstr></property></Properties>"),
    ("word/glossary/document.xml", _part(_run(NUMBER))),
    ("word/charts/chart1.xml", f"<chart><v>{NUMBER}</v></chart>"),
    ("word/diagrams/data1.xml", f"<d xmlns:a=\"a\"><a:p><a:r><a:t>{NUMBER}</a:t></a:r></a:p></d>"),
    ("word/drawing2.xml", f"<d><docPr descr=\"{NUMBER}\"/></d>"),
    ("word/header1.xml", f"<w:hdr xmlns:w=\"{WORD}\"><w:p><w:fldSimple w:instr=\"QUOTE {NUMBER}\"/></w:p></w:hdr>"),
])
async def test_a_number_in_any_text_part_of_the_package_is_found(part, xml):
    found = await check_docx(_docx(_part(_run(TEXT)), **{"/" + part: xml}))
    assert found["residentNumber"] is True
    assert NUMBER not in found["text"]
    assert found["text"].startswith(TEXT)


@pytest.mark.parametrize(("part", "xml"), [
    ("word/_rels/document.xml.rels", f"<Relationships><Relationship Target=\"mailto:a@example.com?subject={NUMBER.replace('-', '%2D')}\" TargetMode=\"External\"/></Relationships>"),
    ("customXml/item1.xml", f"<form><p>{NUMBER}</p></form>"),
    ("customXml/item2.xml", f"<form rrn=\"{NUMBER}\"/>"),
])
async def test_a_number_in_a_link_address_or_in_custom_xml_is_found(part, xml):
    found = await check_docx(_docx(_part(_run(TEXT)), **{"/" + part: xml}))
    assert found["residentNumber"] is True
    assert NUMBER not in found["text"]
    assert MASKED in found["text"]


async def test_a_number_in_a_text_box_is_found():
    box = f"<w:r><w:pict><w:txbxContent><w:p>{_run(NUMBER)}</w:p></w:txbxContent></w:pict></w:r>"
    assert (await check_docx(_docx(_part(_run(TEXT), box))))["residentNumber"] is True


async def test_file_properties_alone_do_not_make_a_docx_readable_and_styles_are_not_read():
    properties = "<Properties><Application>Microsoft Office Word of a long name</Application></Properties>"
    found = await check_docx(_docx(_part(), **{"/docProps/app.xml": properties, "styles": f"<s><v>{NUMBER}</v></s>"}))
    assert (found["readable"], found["residentNumber"]) == (False, False)


@pytest.mark.parametrize("name", ["header1", "footer2", "footnotes", "endnotes", "comments"])
async def test_a_number_in_another_part_is_found_and_the_body_comes_first(name):
    found = await check_docx(_docx(_part(_run(TEXT)), **{name: _part(_run(NUMBER))}))
    assert found == {"readable": True, "scannedPage": False, "residentNumber": True, "kinds": ["RESIDENT_NUMBER"], "holdsFiles": False,
                     "text": f"{TEXT}\n{MASKED}", "notRead": None}


@pytest.mark.parametrize("paragraph", [
    _run(NUMBER),
    _run(NUMBER, "delText"),
    _run(NUMBER, "instrText"),
    # One digit of the number was deleted with change tracking on.
    _run(NUMBER[:-1]) + _run(NUMBER[-1], "delText"),
])
async def test_a_number_in_the_body_is_found_also_when_it_is_deleted_or_a_field_code(paragraph):
    found = await check_docx(_docx(_part(_run(TEXT), paragraph)))
    assert found["residentNumber"] is True
    assert NUMBER not in found["text"]
    assert found["text"].startswith(TEXT)


async def test_a_docx_without_a_number_or_without_text():
    assert await check_docx(_docx(_part(_run(TEXT)))) == {
        "readable": True, "scannedPage": False, "residentNumber": False, "kinds": [], "holdsFiles": False, "text": None, "notRead": None}
    short = await check_docx(_docx(_part(_run("short"))))
    assert (short["readable"], short["notRead"]) == (False, None)


async def test_a_docx_that_cannot_be_read_whole_says_why(monkeypatch):
    for broken in (b"PK\x03\x04 cut", _docx("<w:body"), _docx('<!DOCTYPE x><a/>'), _docx(_part(), header1="<")):
        assert (await check_docx(broken))["notRead"] == "LOCKED_OR_DAMAGED"
    monkeypatch.setattr(readers, "MAX_DOCX_XML", 200)
    body = _part(_run("a" * 20))
    assert (await check_docx(_docx(body)))["notRead"] is None
    # Each part is under the cap, all together are not.
    assert (await check_docx(_docx(body, header1=body)))["notRead"] == "TOO_LONG"


async def test_a_number_on_page_301_of_a_pdf_is_found():
    found = await check_pdf(_pdf(*[[TEXT]] * 300, [NUMBER]))
    assert found["residentNumber"] is True
    assert MASKED in found["text"]


async def test_a_pdf_that_cannot_be_read_whole_says_why(monkeypatch):
    damaged = await check_pdf(b"%PDF-1.7\nbroken")
    locked = _pdf([TEXT]).replace(b"/Root 1 0 R", b"/Root 1 0 R/Encrypt<</Filter/Standard/V 1/R 2/P -4/O<" + b"0" * 64
                                  + b">/U<" + b"1" * 64 + b">>>/ID[<00><00>]")
    for found in (damaged, await check_pdf(locked)):
        assert found == {"readable": False, "scannedPage": False, "residentNumber": False, "kinds": [], "holdsFiles": False, "text": None,
                         "notRead": "LOCKED_OR_DAMAGED"}
    monkeypatch.setattr(pdf_check, "MAX_TEXT_CHARS", 5)
    assert pdf_check.inspect_pdf(_pdf([TEXT])) == {"tooLong": True}

    async def holds_too_much(*_args):
        return b'{"tooLong": true}'

    async def too_slow(*_args):
        raise pdf_text.TooSlow("slow")

    for child in (holds_too_much, too_slow):
        monkeypatch.setattr(pdf_text, "run_child", child)
        assert (await check_pdf(b"%PDF-"))["notRead"] == "TOO_LONG"


def test_the_docx_route_answers_only_an_internal_caller(monkeypatch):
    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)
    body = _docx(_part(_run(TEXT)))
    assert client.post("/internal/docx/check", content=body).status_code == 404
    answer = client.post("/internal/docx/check", content=body, headers={"x-push-internal": "1"})
    assert answer.json()["data"]["readable"] is True
    assert docx_check.check_docx is check_docx


URL = os.environ.get("BILLING_PG_URL", "")


@pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")
async def test_a_later_reader_never_lowers_a_readable_source(caplog):
    import asyncpg

    from app.db import DB, _init_conn
    from app.infrastructure.store_evidence import SourceStore

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    try:
        db = DB(pool)
        user = uuid4()
        await db.q().execute(
            "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'a')",
            user, str(user))
        store = SourceStore(db)
        kept = {}
        for before in ("READABLE", "UNKNOWN"):
            source = uuid4()
            await db.q().execute(
                "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, text_quality) "
                "VALUES ($1, $2, 'a.pdf', 'application/pdf', 1, 'x', 'db://x', 'STORED', $3)", source, user, before)
            await store.set_text_quality(user, source, "UNREADABLE")
            kept[before] = await db.q().fetchval("SELECT text_quality FROM sources WHERE id = $1", source)
        assert kept == {"READABLE": "READABLE", "UNKNOWN": "UNREADABLE"}
        assert "keeps its quality" in caplog.text
    finally:
        await pool.close()
