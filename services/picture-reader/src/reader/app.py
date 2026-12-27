"""HTTP: POST /read for the pictures of one file, GET /health. No file and no log of what was read."""
from __future__ import annotations

import atexit
import hmac
import json
import os
import queue
import select
import socket
import sys
import threading
import time
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from reader.proc import write_frame
from reader.spawn import Child, child_env, spawn_child

SECRET_HEADER = "x-reader-secret"
MAX_PICTURES = 20
MAX_BYTES = 10 * 1024 * 1024
MAX_BODY = MAX_PICTURES * MAX_BYTES + 64 * 1024
# One request is read and this many wait.
MAX_WAITING = 5
# Request bodies held at once, so that waiting ones do not take the memory of the model.
MAX_HELD = 220 * 1024 * 1024
RETRY_AFTER_SEC = 10
READ_SECONDS = 30.0
# The caller stops waiting at 60s, so a read ends then too. Waiting counts.
WHOLE_SECONDS = 60.0


def seconds_from_env(value: str | None = None) -> float:
    """Empty, or outside 0.05 to 30, keeps the limit at 30."""
    text = os.environ.get("READ_SECONDS", "") if value is None else value
    text = text.strip()
    if not text:
        return READ_SECONDS
    try:
        seconds = float(text)
    except ValueError:
        return READ_SECONDS
    if seconds < 0.05 or seconds > 30:
        return READ_SECONDS
    return seconds


def _child_command() -> list[str]:
    return [sys.executable, "-u", "-m", "reader.child"]


class Pictures:
    """One child reads one picture at a time. The model stays in the child, never in this process."""

    def __init__(
        self,
        *,
        seconds: float = READ_SECONDS,
        whole: float = WHOLE_SECONDS,
        command: list[str] | None = None,
        env: dict[str, str] | None = None,
        restart_gap: float = 1.0,
    ) -> None:
        self._seconds = seconds
        self.whole = whole
        self._command = command or _child_command()
        self._env = env
        self._gap = restart_gap
        self._lock = threading.Lock()
        self._state = threading.Lock()
        self._child: Child | None = None
        self._stdin = None
        self._ready = threading.Event()
        self._again = threading.Event()
        self._in_read = threading.Event()
        self._stop = threading.Event()
        self._responses: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self._misses = 0
        self._born = 0.0
        self._spawns = 0
        self._started = False
        self._closed = False
        self._thread = threading.Thread(target=self._boot, name="picture-child", daemon=True)

    def start(self) -> None:
        with self._state:
            if self._started:
                return
            self._started = True
        atexit.register(self.close)
        self._thread.start()

    def ready(self) -> bool:
        return self._ready.is_set()

    def wait_ready(self, timeout: float) -> bool:
        self.start()
        return self._ready.wait(timeout)

    def reading(self) -> bool:
        return self._in_read.is_set()

    def pid(self) -> int | None:
        with self._state:
            child = self._child
        if child is None or not child.alive():
            return None
        return child.pid

    def spawns(self) -> int:
        with self._state:
            return self._spawns

    def close(self) -> None:
        self._closed = True
        self._stop.set()
        self._kill()
        if self._thread.is_alive() and threading.current_thread() is not self._thread:
            self._thread.join(timeout=5)

    def answer(
        self,
        data: bytes,
        deadline: float | None = None,
        gone: Callable[[], bool] | None = None,
    ) -> dict[str, Any] | None:
        self.start()
        if deadline is None:
            deadline = time.monotonic() + self.whole
        left = deadline - time.monotonic()
        if left <= 0 or not self._lock.acquire(timeout=max(0.0, left)):
            return {"ok": False, "why": "UNSURE"}
        try:
            return self._one(data, deadline, gone)
        finally:
            self._lock.release()

    def _one(
        self,
        data: bytes,
        deadline: float,
        gone: Callable[[], bool] | None,
    ) -> dict[str, Any] | None:
        try:
            self._drain()
            left = deadline - time.monotonic()
            if left <= 0 or not self._ready.wait(left):
                return {"ok": False, "why": "UNSURE"}
            if gone is not None and gone():
                return None
            budget = min(self._seconds, deadline - time.monotonic())
            if budget <= 0:
                return {"ok": False, "why": "UNSURE"}
            with self._state:
                stdin = self._stdin
                child = self._child
            if stdin is None or child is None:
                return {"ok": False, "why": "UNSURE"}
            try:
                write_frame(stdin, data)
            except (BrokenPipeError, OSError):
                return {"ok": False, "why": "UNSURE"}
            self._in_read.set()
            try:
                return self._wait(budget, deadline, gone, child)
            finally:
                self._in_read.clear()
        finally:
            del data

    def _wait(
        self,
        budget: float,
        deadline: float,
        gone: Callable[[], bool] | None,
        child: Child,
    ) -> dict[str, Any] | None:
        end = time.monotonic() + budget
        while True:
            if gone is not None and gone():
                self._kill()
                return None
            left = min(end, deadline) - time.monotonic()
            if left <= 0:
                self._kill()
                return {"ok": False, "why": "UNSURE"}
            try:
                item = self._responses.get(timeout=min(0.05, left))
            except queue.Empty:
                if not child.alive():
                    return {"ok": False, "why": "UNSURE"}
                continue
            if item is None:
                return {"ok": False, "why": "UNSURE"}
            return item

    def _drain(self) -> None:
        while True:
            try:
                self._responses.get_nowait()
            except queue.Empty:
                return

    def _kill(self) -> None:
        with self._state:
            child = self._child
        if child is None or not child.alive():
            return
        # Set before the signal: the supervisor can observe the death immediately.
        self._again.set()
        child.kill()
        child.dead.wait(5)

    def _boot(self) -> None:
        while not self._closed:
            try:
                child = spawn_child(self._command, child_env(self._env))
            except Exception as error:
                print(json.dumps({"spawn": type(error).__name__}), file=sys.stderr, flush=True)
                self._misses += 1
                self._pause()
                continue
            with self._state:
                self._child = child
                self._stdin = child.stdin
                self._born = time.monotonic()
                self._spawns += 1
            self._ready.clear()
            became = self._watch(child)
            if self._closed:
                return
            self._after(became)

    def _watch(self, child: Child) -> bool:
        became = False
        try:
            line = child.stdout.readline()
            if line.strip() == b"READY":
                became = True
                self._ready.set()
                while not self._closed:
                    line = child.stdout.readline()
                    if not line:
                        break
                    self._put(line)
        except Exception:
            self._ready.clear()
        self._finish(child)
        return became

    def _put(self, line: bytes) -> None:
        try:
            self._responses.put(json.loads(line))
        except json.JSONDecodeError:
            self._responses.put({"ok": False, "why": "UNSURE"})

    def _finish(self, child: Child) -> None:
        if child.wait(5) is None:
            # Still alive after SIGKILL. Do not start a second model.
            self._closed = True
        self._ready.clear()
        with self._state:
            if self._child is child:
                self._child = None
                self._stdin = None
        child.close_stdio()
        self._responses.put(None)
        child.dead.set()

    def _after(self, became: bool) -> None:
        if self._again.is_set():
            self._again.clear()
            self._misses = 0
            return
        lived = time.monotonic() - self._born
        if not became or lived < self._gap:
            self._misses += 1
            self._pause()
        else:
            self._misses = 0

    def _pause(self) -> None:
        self._stop.wait(min(self._gap * self._misses, 30.0))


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
    pictures.start()
    admission = Admission()

    class Handler(BaseHTTPRequestHandler):
        # Longer than the whole request, so the socket is not what ends a read.
        timeout = 70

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
            if self.path != "/health":
                return self._send(404, {"error": "NOT_FOUND"})
            if pictures.ready():
                return self._send(200, {"ok": True})
            self._send(503, {"ok": False})

        def do_POST(self) -> None:
            arrived = time.monotonic()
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
                self._read(size, arrived)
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

        def _read(self, size: int, arrived: float) -> None:
            deadline = arrived + pictures.whole
            found = parts(self.headers.get("content-type", ""), self.rfile.read(size))
            if not 0 < len(found) <= MAX_PICTURES:
                del found
                return self._send(400, {"error": "INVALID_REQUEST"})
            answers = []
            for index in range(len(found)):
                if self._gone():
                    self._drop(found)
                    self.close_connection = True
                    return
                data = found[index]
                found[index] = b""
                if time.monotonic() >= deadline:
                    answers.append({"ok": False, "why": "UNSURE"})
                    del data
                    continue
                got = pictures.answer(data, deadline=deadline, gone=self._gone)
                del data
                if got is None:
                    self._drop(found)
                    self.close_connection = True
                    return
                answers.append(got)
            self._drop(found)
            why = [answer["why"] for answer in answers if not answer["ok"]]
            ms = round((time.monotonic() - arrived) * 1000)
            print(json.dumps({"pictures": len(answers), "ms": ms, "why": why}), flush=True)
            self._send(200, {"pictures": answers})

        def _drop(self, found: list[bytes]) -> None:
            for index in range(len(found)):
                found[index] = b""

    return Server(address, Handler)


def main() -> None:
    secret = os.environ.get("READER_SHARED_SECRET", "")
    pictures = Pictures(seconds=seconds_from_env())
    make_server(("0.0.0.0", int(os.environ.get("PORT", "8080"))), secret, pictures).serve_forever()


if __name__ == "__main__":
    main()
