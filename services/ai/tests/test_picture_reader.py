import asyncio

import httpx
import pytest

from app.ingest import picture_reader
from app.ingest.picture_reader import PictureRead, read_pictures

BOX = [1, 2, 3, 4, 5, 6, 7, 8]
CLEAN = {"ok": True, "text": "hello", "maskedKinds": [], "boxes": []}
NUMBER = {"ok": True, "text": "card ****", "maskedKinds": ["CARD"], "boxes": [BOX]}
UNSURE = {"ok": False, "why": "UNSURE"}


@pytest.fixture(autouse=True)
def _reader(monkeypatch):
    monkeypatch.setenv("PICTURE_READER_FROM", "2020-01-01")
    monkeypatch.setenv("PICTURE_READER_URL", "http://reader.test/")
    monkeypatch.setenv("READER_SHARED_SECRET", "s")


def _answering(answer, sent: list | None = None) -> httpx.MockTransport:
    def handle(request: httpx.Request) -> httpx.Response:
        if sent is not None:
            sent.append(request)
        if isinstance(answer, Exception):
            raise answer
        return answer

    return httpx.MockTransport(handle)


def _pictures(*answers: dict) -> httpx.Response:
    return httpx.Response(200, json={"pictures": list(answers)})


async def test_one_answer_per_picture_in_order():
    sent: list = []
    found = await read_pictures([b"one", b"two", b"three"], _answering(_pictures(CLEAN, NUMBER, UNSURE), sent))
    assert found == [PictureRead(True, text="hello"),
                     PictureRead(True, text="card ****", kinds=("CARD",), boxes=(tuple(BOX),)),
                     PictureRead(False, why="UNSURE")]
    assert [read.holds_number for read in found] == [False, True, False]
    assert str(sent[0].url) == "http://reader.test/read" and sent[0].headers["x-reader-secret"] == "s"
    assert sent[0].content.count(b'name="picture"') == 3


def test_a_hidden_run_of_no_kind_is_still_a_number():
    assert PictureRead(True, boxes=(tuple(BOX),)).holds_number


@pytest.mark.parametrize("answer", [
    httpx.Response(503, json={"error": "BUSY"}),
    httpx.ConnectTimeout("no answer"),
    httpx.ReadTimeout("no answer"),
    httpx.Response(200, text="<html>"),
    httpx.Response(200, json={"pictures": []}),
    httpx.Response(200, json={"pictures": [CLEAN, CLEAN]}),
    _pictures({"ok": True}),
    _pictures({**CLEAN, "maskedKinds": ["OTHER"]}),
    _pictures({**CLEAN, "boxes": [[1, 2]]}),
    _pictures({"ok": False}),
    httpx.Response(200, json=[]),
])
async def test_anything_but_a_whole_answer_is_not_checked(answer):
    assert await read_pictures([b"one"], _answering(answer)) is None


async def test_nothing_is_sent_without_an_address_or_past_the_limit(monkeypatch):
    sent: list = []
    assert await read_pictures([b"x"] * 21, _answering(_pictures(CLEAN), sent)) is None
    monkeypatch.delenv("PICTURE_READER_URL")
    assert await read_pictures([b"x"], _answering(_pictures(CLEAN), sent)) is None
    assert sent == []


async def test_the_whole_call_has_a_limit(monkeypatch):
    monkeypatch.setattr(picture_reader, "_WHOLE_S", 0.05)

    async def slow(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(1)
        return _pictures(CLEAN)

    assert await read_pictures([b"x"], httpx.MockTransport(slow)) is None
