"""HTTP: POST /read for the pictures of one file, GET /health. No file and no log of what was read."""
from __future__ import annotations

import hmac
import json
import os
import select
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from reader.bands import bands, read_again, read_lines
from reader.mask import mask_picture
from reader.read import MAX_DOUBLE_SIDE, MAX_SIDE, Reader, Refused, decode
from reader.sure import judge

SECRET_HEADER = "x-reader-secret"
MAX_PICTURES = 20
MAX_BYTES = 10 * 1024 * 1024
MAX_BODY = MAX_PICTURES * MAX_BYTES + 64 * 1024
# One request is read and this many wait.
MAX_WAITING = 5
# Request bodies held at once, so that waiting ones do not take the memory of the model.
MAX_HELD = 220 * 1024 * 1024
RETRY_AFTER_SEC = 10
READ_SECONDS = 20.0


def read_picture(reader: Reader, data: bytes) -> dict[str, Any]:
    if len(data) > MAX_BYTES:
        raise Refused("TOO_LARGE")
    picture = decode(data)
    shown = picture.copy()
    shown.thumbnail((MAX_SIDE, MAX_SIDE))
    width = picture.width
    # The full picture is not held while the model reads.
    del picture
    lines = judge(
        shown,
        read_lines(reader, shown),
        lambda small: read_again(reader, shown, small, MAX_DOUBLE_SIDE),
        lambda: any(reader.shows_writing(band) for band in bands(shown)),
    )
    masked, kinds = mask_picture([line.text for line in lines])
    back = width / shown.width
    boxes = [
        [round(value * back) for value in line.box]
        for line, hidden in zip(lines, masked, strict=True)
        if hidden != line.text
    ]
    return {"ok": True, "text": "\n".join(masked), "maskedKinds": kinds, "boxes": boxes}


class Pictures:
    """One picture at a time. A read that takes too long is answered UNSURE and finishes before the next one."""

    def __init__(self, reader: Reader, seconds: float = READ_SECONDS) -> None:
        self._reader = reader
        self._seconds = seconds
        self._lock = threading.Lock()

    def answer(self, data: bytes) -> dict[str, Any]:
        self._lock.acquire()
        done = threading.Event()
        result: list[dict[str, Any]] = []

        def work() -> None:
            try:
                result.append(read_picture(self._reader, data))
            except Refused as refused:
                result.append({"ok": False, "why": refused.why})
            except Exception as error:  # A failed read is no read; the message could quote the picture.
                print(json.dumps({"error": type(error).__name__}), file=sys.stderr, flush=True)
                result.append({"ok": False, "why": "UNSURE"})
            finally:
                self._lock.release()
                done.set()

        threading.Thread(target=work, daemon=True).start()
        done.wait(self._seconds)
        return result[0] if result else {"ok": False, "why": "UNSURE"}


class Admission:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._requests = 0
        self._held = 0

    def enter(self, size: int) -> bool:
        with self._lock:
            if self._requests > MAX_WAITING or (self._requests and self._held + size > MAX_HELD):
                return False
            self._requests += 1
            self._held += size
            return True

    def leave(self, size: int) -> None:
        with self._lock:
            self._requests -= 1
            self._held -= size


def parts(content_type: str, body: bytes) -> list[bytes]:
    """The contents of a multipart body; empty when it is none."""
    kind, _, parameter = content_type.partition(";")
    name, _, boundary = parameter.strip().partition("=")
    if not kind.strip().lower().startswith("multipart/") or name.lower() != "boundary" or not boundary:
        return []
    pieces = (b"\r\n" + body).split(b"\r\n--" + boundary.strip('"').encode("latin-1"))
    found = []
    for piece in pieces[1:]:
        if piece.startswith(b"--"):
            return found
        _, blank, content = piece.partition(b"\r\n\r\n")
        if not blank:
            break
        found.append(content)
    return []


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # The default of 5 is less than the waiting line, so a burst would be dropped instead of answered.
    request_queue_size = 32


def make_server(address: tuple[str, int], secret: str, pictures: Pictures) -> ThreadingHTTPServer:
    if not secret:
        raise ValueError("READER_SHARED_SECRET is not set")
    admission = Admission()

    class Handler(BaseHTTPRequestHandler):
        timeout = 30

        def log_message(self, format: str, *args: object) -> None:
            pass

        def _send(self, status: int, body: dict[str, Any]) -> None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8", "replace")
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            self._send(*((200, {"ok": True}) if self.path == "/health" else (404, {"error": "NOT_FOUND"})))

        def do_POST(self) -> None:
            if self.path != "/read":
                return self._send(404, {"error": "NOT_FOUND"})
            given = self.headers.get(SECRET_HEADER, "").encode("latin-1")
            if not hmac.compare_digest(given, secret.encode()):
                return self._send(401, {"error": "UNAUTHENTICATED"})
            length = self.headers.get("content-length", "")
            if not length.isdigit() or int(length) > MAX_BODY:
                return self._send(413, {"error": "TOO_LARGE"})
            size = int(length)
            if not admission.enter(size):
                # Read and drop the body: closing on unread bytes resets the connection before the answer arrives.
                left = size
                while left and (chunk := self.rfile.read(min(left, 65536))):
                    left -= len(chunk)
                return self._send(503, {"error": "BUSY", "retryAfterSec": RETRY_AFTER_SEC})
            try:
                self._read(size)
            finally:
                admission.leave(size)

        def _gone(self) -> bool:
            """Whether the caller has closed the connection."""
            if not select.select([self.connection], [], [], 0)[0]:
                return False
            try:
                return not self.connection.recv(1, socket.MSG_PEEK)
            except OSError:
                return True

        def _read(self, size: int) -> None:
            started = time.monotonic()
            found = parts(self.headers.get("content-type", ""), self.rfile.read(size))
            if not 0 < len(found) <= MAX_PICTURES:
                return self._send(400, {"error": "INVALID_REQUEST"})
            answers = []
            for data in found:
                # Nobody waits for the rest: the next request should not.
                if self._gone():
                    self.close_connection = True
                    return
                answers.append(pictures.answer(data))
            why = [answer["why"] for answer in answers if not answer["ok"]]
            ms = round((time.monotonic() - started) * 1000)
            print(json.dumps({"pictures": len(answers), "ms": ms, "why": why}), flush=True)
            self._send(200, {"pictures": answers})

    return Server(address, Handler)


def main() -> None:
    secret = os.environ.get("READER_SHARED_SECRET", "")
    pictures = Pictures(Reader())
    make_server(("0.0.0.0", int(os.environ.get("PORT", "8080"))), secret, pictures).serve_forever()


if __name__ == "__main__":
    main()
