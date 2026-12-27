"""The HTTP side: who may ask, how much, how many, and that nothing of a picture is logged."""
from __future__ import annotations

import json
import random
import threading
import urllib.error
import urllib.request
from collections.abc import Iterator

import pytest
from made import labelled, packed, page
from reader import app

SECRET = "test-only"


def serve(pictures: app.Pictures) -> Iterator[str]:
    server = app.make_server(("127.0.0.1", 0), SECRET, pictures)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


@pytest.fixture(scope="module")
def url() -> Iterator[str]:
    pictures = app.Pictures()
    server = serve(pictures)
    try:
        base = next(server)
        assert pictures.wait_ready(180)
        yield base
    finally:
        pictures.close()
        next(server, None)


def post(url: str, pictures: list[bytes], secret: str = SECRET) -> tuple[int, dict]:
    body = b"".join(
        b'--edge\r\ncontent-disposition: form-data; name="picture"; filename="a"\r\n\r\n' + data + b"\r\n"
        for data in pictures
    ) + b"--edge--\r\n"
    headers = {"content-type": "multipart/form-data; boundary=edge", app.SECRET_HEADER: secret}
    try:
        with urllib.request.urlopen(urllib.request.Request(f"{url}/read", body, headers), timeout=60) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


def test_two_pictures_in_one_request_and_a_log_without_them(url: str, capfd: pytest.CaptureFixture[str]) -> None:
    text, number = labelled(random.Random(3), "account")
    status, body = post(url, [packed(page([text], 34)), b"nothing"])
    first, second = body["pictures"]
    assert status == 200 and first["ok"] and "ACCOUNT" in first["maskedKinds"]
    assert second == {"ok": False, "why": "NOT_A_PICTURE"}
    logged = "".join(capfd.readouterr())
    assert '"pictures": 2' in logged and number[:6] not in logged and "계좌" not in logged


def test_health(url: str) -> None:
    with urllib.request.urlopen(f"{url}/health", timeout=5) as response:
        assert json.load(response) == {"ok": True}


@pytest.mark.parametrize(("pictures", "secret", "status"), [
    ([b"x"], "", 401), ([b"x"], "wrong", 401), ([], SECRET, 400), ([b"x"] * 21, SECRET, 400),
])
def test_refused_requests(url: str, pictures: list[bytes], secret: str, status: int) -> None:
    assert post(url, pictures, secret)[0] == status


def test_a_picture_over_10_mb(url: str) -> None:
    assert post(url, [bytes(app.MAX_BYTES + 1)])[1]["pictures"] == [{"ok": False, "why": "TOO_LARGE"}]


def test_no_secret_no_server() -> None:
    with pytest.raises(ValueError):
        app.make_server(("127.0.0.1", 0), "", app.Pictures())


def test_one_reads_five_wait_and_the_next_is_told_to_come_back() -> None:
    admission = app.Admission()
    assert [admission.enter(1) for _ in range(7)] == [True] * 6 + [False]
    admission.leave(1)
    assert admission.enter(1)
    held = app.Admission()
    assert held.enter(app.MAX_HELD) and not held.enter(1)


