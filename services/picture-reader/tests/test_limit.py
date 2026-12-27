"""A read ends at its limit: the child is gone, and the next picture is read."""
from __future__ import annotations

import json
import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Iterator

import pytest
from reader import app
from reader import standin

SECRET = "test-only"
OK = {"ok": True, "text": "ok", "maskedKinds": [], "boxes": []}
UNSURE = {"ok": False, "why": "UNSURE"}


def serve(pictures: app.Pictures) -> Iterator[str]:
    server = app.make_server(("127.0.0.1", 0), SECRET, pictures)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


def post(url: str, pictures: list[bytes]) -> tuple[int, dict]:
    body = b"".join(
        b'--edge\r\ncontent-disposition: form-data; name="picture"; filename="a"\r\n\r\n' + data + b"\r\n"
        for data in pictures
    ) + b"--edge--\r\n"
    headers = {"content-type": "multipart/form-data; boundary=edge", app.SECRET_HEADER: SECRET}
    try:
        with urllib.request.urlopen(urllib.request.Request(f"{url}/read", body, headers), timeout=10) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


def health(url: str) -> int:
    try:
        with urllib.request.urlopen(f"{url}/health", timeout=2) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


@pytest.fixture
def opened():
    started: list[app.Pictures] = []

    def open_pictures(**kwargs) -> app.Pictures:
        kwargs.setdefault("command", standin.command())
        pictures = app.Pictures(**kwargs)
        pictures.start()
        started.append(pictures)
        return pictures

    yield open_pictures
    for pictures in started:
        pictures.close()


def test_read_seconds(monkeypatch: pytest.MonkeyPatch) -> None:
    assert app.seconds_from_env("") == 30
    assert app.seconds_from_env("   ") == 30
    assert app.seconds_from_env("0.05") == 0.05
    assert app.seconds_from_env("30") == 30
    assert app.seconds_from_env("0.049") == 30
    assert app.seconds_from_env("31") == 30
    assert app.seconds_from_env("nope") == 30
    monkeypatch.setenv("READ_SECONDS", "0.2")
    assert app.seconds_from_env() == 0.2
    monkeypatch.setenv("READ_SECONDS", "")
    assert app.seconds_from_env() == 30


def _killed_then_read(opened, payload: bytes) -> None:
    pictures = opened(seconds=0.05, whole=3, restart_gap=0.2)
    assert pictures.wait_ready(5)
    threads = threading.active_count()
    old = pictures.pid()
    assert old is not None
    started = time.monotonic()
    assert pictures.answer(payload) == UNSURE
    assert time.monotonic() - started < 2
    with pytest.raises(ProcessLookupError):
        os.kill(old, 0)
    assert threading.active_count() == threads
    assert pictures.answer(b"plain") == OK
    assert pictures.pid() not in (None, old)


def test_a_read_that_sleeps_is_killed_and_the_next_is_read(opened) -> None:
    _killed_then_read(opened, b"SLEEP")


def test_a_read_that_burns_cpu_is_killed_and_the_next_is_read(opened) -> None:
    _killed_then_read(opened, b"BURN")


def test_a_child_that_exits_is_unsure_and_the_next_is_read(opened) -> None:
    pictures = opened(seconds=1, whole=3, restart_gap=0.2)
    assert pictures.wait_ready(5)
    old = pictures.pid()
    assert pictures.answer(b"DIE") == UNSURE
    with pytest.raises(ProcessLookupError):
        os.kill(old, 0)
    assert pictures.answer(b"plain") == OK


def test_a_child_that_cannot_start_does_not_spin(opened) -> None:
    pictures = opened(
        command=[sys.executable, "-c", "import sys; sys.exit(1)"],
        restart_gap=0.2,
    )
    time.sleep(0.55)
    assert 1 <= pictures.spawns() <= 4
    assert not pictures.ready()


def test_health_is_down_until_a_child_is_ready() -> None:
    pictures = app.Pictures(command=standin.command(), env={"STANDIN_PAUSE": "1"})
    server = serve(pictures)
    try:
        url = next(server)
        assert health(url) == 503
        assert pictures.wait_ready(4)
        assert health(url) == 200
    finally:
        pictures.close()
        next(server, None)


def test_three_slow_pictures_stop_at_the_whole_request() -> None:
    pictures = app.Pictures(seconds=30, whole=0.3, command=standin.command())
    server = serve(pictures)
    try:
        url = next(server)
        assert pictures.wait_ready(5)
        started = time.monotonic()
        status, body = post(url, [b"SLEEP", b"SLEEP", b"SLEEP"])
        elapsed = time.monotonic() - started
    finally:
        pictures.close()
        next(server, None)
    assert status == 200
    assert body["pictures"] == [UNSURE, UNSURE, UNSURE]
    assert elapsed < 0.9


def test_two_requests_at_once_both_end() -> None:
    pictures = app.Pictures(seconds=30, whole=0.35, command=standin.command())
    server = serve(pictures)
    try:
        url = next(server)
        assert pictures.wait_ready(5)
        answers: list[tuple[int, dict]] = []
        threads = [threading.Thread(target=lambda: answers.append(post(url, [b"SLEEP"]))) for _ in range(2)]
        started = time.monotonic()
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(3)
        elapsed = time.monotonic() - started
    finally:
        pictures.close()
        next(server, None)
    assert elapsed < 1
    assert [body["pictures"] for _, body in answers] == [[UNSURE], [UNSURE]]


def test_two_requests_at_once_are_both_read() -> None:
    pictures = app.Pictures(seconds=2, whole=3, command=standin.command())
    server = serve(pictures)
    try:
        url = next(server)
        assert pictures.wait_ready(5)
        answers: list[tuple[int, dict]] = []
        threads = [threading.Thread(target=lambda: answers.append(post(url, [b"plain"]))) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(5)
    finally:
        pictures.close()
        next(server, None)
    assert [body["pictures"] for _, body in answers] == [[OK], [OK]]


def test_one_reads_and_the_seventh_is_told_to_come_back() -> None:
    pictures = app.Pictures(seconds=5, whole=10, command=standin.command())
    server = serve(pictures)
    try:
        url = next(server)
        assert pictures.wait_ready(5)
        answers: list[tuple[int, dict]] = []
        threads = [threading.Thread(target=lambda: answers.append(post(url, [b"SLOW"]))) for _ in range(7)]
        started = time.monotonic()
        for thread in threads:
            thread.start()
        while not answers and time.monotonic() - started < 2:
            time.sleep(0.02)
        assert answers[0][0] == 503
        for thread in threads:
            thread.join(15)
    finally:
        pictures.close()
        next(server, None)
    assert sorted(status for status, _ in answers) == [200] * 6 + [503]


def test_a_caller_that_hangs_up_ends_the_read(capfd: pytest.CaptureFixture[str]) -> None:
    pictures = app.Pictures(seconds=5, whole=5, command=standin.command())
    server = serve(pictures)
    try:
        url = next(server)
        assert pictures.wait_ready(5)
        port = int(url.rsplit(":", 1)[1])
        body = b"".join(
            b'--edge\r\ncontent-disposition: form-data; name="picture"\r\n\r\n' + data + b"\r\n"
            for data in (b"SLEEP", b"plain", b"plain")
        ) + b"--edge--\r\n"
        caller = socket.create_connection(("127.0.0.1", port))
        caller.sendall(
            f"POST /read HTTP/1.1\r\nhost: x\r\n{app.SECRET_HEADER}: {SECRET}\r\n"
            f"content-type: multipart/form-data; boundary=edge\r\ncontent-length: {len(body)}\r\n\r\n".encode()
            + body
        )
        deadline = time.monotonic() + 2
        while not pictures.reading() and time.monotonic() < deadline:
            time.sleep(0.02)
        assert pictures.reading()
        old = pictures.pid()
        caller.close()
        gone = time.monotonic() + 2
        while time.monotonic() < gone:
            try:
                os.kill(old, 0)
            except ProcessLookupError:
                break
            time.sleep(0.02)
        else:
            raise AssertionError("child still alive")
        assert capfd.readouterr().err.count("GOT") == 1
        status, answer = post(url, [b"plain"])
    finally:
        pictures.close()
        next(server, None)
    assert status == 200 and answer["pictures"] == [OK]
