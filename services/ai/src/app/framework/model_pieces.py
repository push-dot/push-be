"""Join the text pieces of one streamed answer that arrive close together.

A frame is joined only when it is the same event as the one before it, with more text. Anything else
(a comment, a tool call, reasoning, a finish, usage, a frame that does not parse) keeps its bytes.
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import json
from collections.abc import AsyncIterator
from typing import Any, ClassVar, NamedTuple

from app.framework.tasks import spawn

_OPEN_FOR_A_LONGER_PAUSE = 30
_MISSING = object()


class Joined(NamedTuple):
    data: bytes
    text: bool


class _Text(NamedTuple):
    obj: dict[str, Any]
    text: str
    created: Any


def _text_object(frame: bytes) -> _Text | None:
    """A text piece: one choice, text in `delta.content`, and no finish, usage or error."""
    if not frame.startswith(b"data: {"):
        return None
    try:
        obj = json.loads(frame[len(b"data: "):])
    except json.JSONDecodeError:
        return None
    if not isinstance(obj, dict):
        return None
    if obj.get("usage") is not None or obj.get("error") is not None:
        return None
    choices = obj.get("choices")
    if not isinstance(choices, list) or len(choices) != 1 or not isinstance(choices[0], dict):
        return None
    choice = choices[0]
    if choice.get("finish_reason") is not None:
        return None
    delta = choice.get("delta")
    if not isinstance(delta, dict):
        return None
    content = delta.get("content")
    if not isinstance(content, str) or content == "":
        return None
    created = obj.pop("created", _MISSING)
    delta["content"] = ""
    return _Text(obj, content, created)


def _has_text(data: bytes) -> bool:
    sample = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    parts = sample.split(b"\n\n")
    frames = parts[:-1] if sample.endswith(b"\n\n") else parts
    return any(_text_object(frame) is not None for frame in frames)


def join_frames(data: bytes) -> Joined:
    """Whole SSE frames in, the same bytes out, except text frames that are one event joined into the first."""
    if b"\r" in data:
        return Joined(data, _has_text(data))
    if not data:
        return Joined(data, False)
    parts = data.split(b"\n\n")
    trailing = data.endswith(b"\n\n")
    frames = parts[:-1] if trailing else parts
    text = False
    out: list[bytes] = []
    group: list[_Text] = []
    group_raw: bytes | None = None
    any_joined = False

    def flush() -> None:
        nonlocal group, group_raw, any_joined
        if not group or group_raw is None:
            return
        if len(group) == 1:
            out.append(group_raw)
        else:
            first = group[0]
            obj = copy.deepcopy(first.obj)
            obj["choices"][0]["delta"]["content"] = "".join(item.text for item in group)
            if first.created is not _MISSING:
                obj["created"] = first.created
            out.append(b"data: " + json.dumps(obj, ensure_ascii=False).encode())
            any_joined = True
        group = []
        group_raw = None

    for frame in frames:
        piece = _text_object(frame)
        if piece is None:
            flush()
            out.append(frame)
            continue
        text = True
        if group and group[0].obj == piece.obj:
            group.append(piece)
            continue
        flush()
        group = [piece]
        group_raw = frame
    flush()
    if not any_joined:
        return Joined(data, text)
    body = b"\n\n".join(out)
    if trailing:
        body += b"\n\n"
    return Joined(body, text)


def _saw_end(data: bytes | bytearray) -> bool:
    """A finish or `[DONE]` has arrived, so there is nothing further to wait for."""
    if b"[DONE]" in data:
        return True
    key = b'"finish_reason"'
    start = 0
    while True:
        found = data.find(key, start)
        if found < 0:
            return False
        rest = data[found + len(key):].lstrip(b" \t")
        if rest.startswith(b":"):
            rest = rest[1:].lstrip(b" \t")
            if not rest.startswith(b"null"):
                return True
        start = found + len(key)


def _last_separator(data: bytes) -> int:
    """Index just after the last empty line, or 0 when the buffer holds no whole frame."""
    cut = 0
    for sep in (b"\r\n\r\n", b"\n\n", b"\r\r"):
        at = data.rfind(sep)
        if at >= 0:
            cut = max(cut, at + len(sep))
    return cut


class Pieces:
    """There is at most one pause for each real network read.
    Each real read takes all that arrived during the pause."""

    open: ClassVar[int] = 0

    def __init__(self, parts: AsyncIterator[bytes]) -> None:
        self._source = parts
        self._buf = bytearray()
        self._out: list[bytes] = []
        self._event = asyncio.Event()
        self._closing = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self._text_out = False
        self._end_seen = False
        self._done = False
        self._error: BaseException | None = None

    def __aiter__(self) -> Pieces:
        return self

    async def __anext__(self) -> bytes:
        self._ensure()
        while True:
            self._fill()
            if self._out:
                return self._out.pop(0)
            if self._error is not None:
                err = self._error
                self._error = None
                self._done = True
                raise err
            if self._done:
                raise StopAsyncIteration
            await self._event.wait()
            self._event.clear()

    async def aclose(self, limit: float = 0) -> None:
        """No new wait starts, a wait that has started ends, then the reader is given `limit` seconds to finish."""
        self._closing.set()
        task = self._ensure()
        if not task.done():
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(asyncio.shield(task), limit)
        if not task.done():
            task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await task

    def _ensure(self) -> asyncio.Task[None]:
        if self._task is None:
            self._task = spawn(self._read(), name="model_http.pieces")
        return self._task

    def _fill(self) -> None:
        raw = bytes(self._buf)
        ended = self._done or self._error is not None
        cut = _last_separator(raw)
        if cut:
            head, tail = raw[:cut], raw[cut:]
            del self._buf[:cut]
            joined = join_frames(head)
            if joined.text:
                self._text_out = True
            if joined.data:
                self._out.append(joined.data)
            if ended and tail:
                self._out.append(tail)
                self._buf.clear()
        elif ended and raw:
            self._out.append(raw)
            self._buf.clear()

    def _add(self, part: bytes) -> None:
        self._buf.extend(part)
        if _saw_end(part) or _saw_end(self._buf):
            self._end_seen = True

    async def _read(self) -> None:
        Pieces.open += 1
        loop = asyncio.get_running_loop()
        try:
            while True:
                turned = False

                def mark() -> None:
                    nonlocal turned
                    turned = True

                handle = loop.call_soon(mark)
                try:
                    part = await anext(self._source)
                except StopAsyncIteration:
                    self._done = True
                    return
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    self._error = exc
                    return
                finally:
                    if not turned:
                        handle.cancel()
                fresh = turned
                self._add(part)
                if fresh and self._text_out and not self._end_seen and not self._closing.is_set():
                    with contextlib.suppress(TimeoutError):
                        await asyncio.wait_for(self._closing.wait(), pause())
                self._event.set()
        finally:
            Pieces.open -= 1
            self._event.set()


def pause() -> float:
    """How long to hold a read so text that is already on the way can leave as one piece."""
    return 0.2 if Pieces.open > _OPEN_FOR_A_LONGER_PAUSE else 0.1
