"""Frames on the pipe between the server and the one child. Nothing is written to disk."""
from __future__ import annotations

import json
import os
import struct
import sys
from collections.abc import Callable
from typing import Any

# One picture, plus the header the server already accepted past MAX_BYTES.
MAX_FRAME = 11 * 1024 * 1024


def open_protocol():
    """Keep the pipe for answers. Prints, including the model's, go to stderr."""
    protocol = os.fdopen(os.dup(1), "wb", buffering=0)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return protocol


def ready(protocol) -> None:
    protocol.write(b"READY\n")
    protocol.flush()


def _write_all(stream, data: bytes) -> None:
    view = memoryview(data)
    while view:
        wrote = stream.write(view)
        if not wrote:
            raise BrokenPipeError
        view = view[wrote:]


def write_frame(stream, data: bytes) -> None:
    if len(data) > MAX_FRAME:
        raise ValueError("frame")
    _write_all(stream, struct.pack(">I", len(data)))
    _write_all(stream, data)
    stream.flush()


def _read_exact(stream, size: int) -> bytes | None:
    buf = bytearray()
    while len(buf) < size:
        chunk = stream.read(size - len(buf))
        if not chunk:
            return None
        buf += chunk
    return bytes(buf)


def read_frame(stream) -> bytes | None:
    header = _read_exact(stream, 4)
    if header is None:
        return None
    size = struct.unpack(">I", header)[0]
    if size > MAX_FRAME:
        return None
    return _read_exact(stream, size)


def serve(handle: Callable[[bytes], dict[str, Any]], protocol) -> None:
    stdin = sys.stdin.buffer
    while True:
        frame = read_frame(stdin)
        if frame is None:
            return
        try:
            answer = handle(frame)
        except Exception as error:
            # The message can quote the picture.
            print(json.dumps({"error": type(error).__name__}), file=sys.stderr, flush=True)
            answer = {"ok": False, "why": "UNSURE"}
        finally:
            del frame
        line = json.dumps(answer, ensure_ascii=False).encode("utf-8")
        protocol.write(line + b"\n")
        protocol.flush()
