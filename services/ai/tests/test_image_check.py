import asyncio
import contextlib
import io
import json
import os
import socket
import time
import zipfile
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from PIL import Image, ImageDraw, ImageFont

from app.api.routers import internal
from app.ingest.docx_check import check_docx
from app.ingest.pdf_check import check_pdf
from app.ingest.picture_paint import masked_picture
from app.ingest.picture_reader import PictureRead


@pytest.fixture(autouse=True)
def _reader(monkeypatch):
    monkeypatch.setenv("PICTURE_READER_FROM", "2020-01-01")
    monkeypatch.setenv("PICTURE_READER_URL", "http://reader.test/")
    monkeypatch.setenv("READER_SHARED_SECRET", "s")


async def _ask(headers: dict | None = None, body: bytes = b"png") -> httpx.Response:
    app = FastAPI()
    app.include_router(internal.router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://ai.test") as client:
        return await client.post("/internal/image/check", content=body,
                                 headers={"x-push-internal": "1"} if headers is None else headers)


@pytest.mark.parametrize(("read", "expected"), [
    (PictureRead(True, text="a"), {"state": "CLEAN", "kinds": []}),
    (PictureRead(True, kinds=("CARD",)), {"state": "NUMBER", "kinds": ["CARD"]}),
    (PictureRead(False, why="BLURRED"), {"state": "UNREADABLE", "kinds": []}),
    (None, None),
])
async def test_the_route_answers_a_state_or_503(monkeypatch, read, expected):
    async def reads(pictures: list[bytes]):
        return None if read is None else [read]

    monkeypatch.setattr(internal, "read_pictures", reads)
    response = await _ask()
    assert response.status_code == (503 if expected is None else 200)
    assert expected is None or response.json()["data"] == expected


async def test_the_route_is_for_core_only_and_checks_nothing_when_off(monkeypatch):
    assert (await _ask(headers={})).status_code == 404
    monkeypatch.setenv("PICTURE_READER_FROM", "off")
    assert (await _ask()).status_code == 503


# ---- the real reader, where it is installed (uv sync in services/picture-reader)

_READER = Path(__file__).resolve().parents[2] / "picture-reader"
_FONT = next((path for path in (os.environ.get("READER_TEST_FONT", ""), "/usr/share/fonts/truetype/nanum/NanumGothic.ttf",
                                "/System/Library/Fonts/AppleSDGothicNeo.ttc") if path and Path(path).exists()), None)


def _picture(text: str) -> bytes:
    picture = Image.new("RGB", (900, 200), "white")
    ImageDraw.Draw(picture).text((40, 70), text, fill="black", font=ImageFont.truetype(_FONT, 40))
    out = io.BytesIO()
    picture.save(out, "PNG")
    return out.getvalue()


async def _answers(url: str) -> None:
    """The reader takes a few seconds to load its models."""
    deadline = time.monotonic() + 60
    async with httpx.AsyncClient(timeout=1) as client:
        while time.monotonic() < deadline:
            with contextlib.suppress(httpx.HTTPError):
                await client.get(url)
                return
            await asyncio.sleep(0.5)


@pytest.mark.skipif(not (_READER / ".venv").exists() or _FONT is None, reason="the picture reader is not installed here")
async def test_the_real_reader_through_the_route(monkeypatch):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    env = {**os.environ, "PORT": str(port), "READER_SHARED_SECRET": "s",
           "PYTHONPATH": f"{_READER / 'src'}:{_READER.parent / 'ai/src'}"}
    server = await asyncio.create_subprocess_exec(
        str(_READER / ".venv/bin/python"), "-m", "reader.app", env=env, stdout=asyncio.subprocess.DEVNULL)
    try:
        url = f"http://127.0.0.1:{port}"
        monkeypatch.setenv("PICTURE_READER_URL", url)
        await _answers(url + "/health")
        clean = (await _ask(body=_picture("안녕하세요 반갑습니다"))).json()
        number = (await _ask(body=_picture("주민등록번호 900101-1234567"))).json()
        assert clean["data"]["state"] == "CLEAN", json.dumps(clean)
        assert number["data"] == {"state": "NUMBER", "kinds": ["RESIDENT_NUMBER"]}, json.dumps(number)

        picture = Image.open(io.BytesIO(_picture("주민등록번호 900101-1234567")))
        scan, word = io.BytesIO(), io.BytesIO()
        picture.save(scan, "PDF")
        with zipfile.ZipFile(word, "w") as archive:
            archive.writestr("word/document.xml",
                             '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                             "<w:body><w:p><w:r><w:t>백엔드 개발자로 오래 일했어요</w:t></w:r></w:p></w:body></w:document>")
            archive.writestr("word/media/image1.png", _picture("주민등록번호 900101-1234567"))
        for found in (await check_pdf(scan.getvalue()), await check_docx(word.getvalue())):
            assert found["kinds"] == ["RESIDENT_NUMBER"] and "1234567" not in found["text"], json.dumps(found)
        painted = await masked_picture(_picture("주민등록번호 900101-1234567"))
        assert painted is not None and painted["state"] == "MASKED", json.dumps(painted)
    finally:
        server.kill()
        await server.wait()
