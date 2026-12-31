"""Join the text pieces of one streamed answer that arrive close together.

A frame is joined only when it is the same event as the one before it, with more text. Anything else
(a comment, a tool call, reasoning, a finish, usage, a frame that does not parse) keeps its bytes.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections.abc import AsyncIterator
from time import monotonic
from typing import Any, ClassVar, NamedTuple

from app.framework.tasks import spawn

# A read this short already had its bytes; it does not start another wait.
_ALREADY_S = 0.002
_OPEN_FOR_A_LONGER_PAUSE = 30


class Joined(NamedTuple):
    data: bytes
    text: bool


class _End:
    pass


_END = _End()


class _NotReady(Exception):
    pass


def _text_object(frame: bytes) -> dict[str, Any] | None:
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
    return obj


def _same_event(left: dict[str, Any], right: dict[str, Any]) -> bool:
    """Equal once the text and the top-level `created` are set aside."""
    def signature(obj: dict[str, Any]) -> Any:
        copy = json.loads(json.dumps(obj))
        copy.pop("created", None)
        copy["choices"][0]["delta"]["content"] = ""
        return copy

    return signature(left) == signature(right)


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
    pending: dict[str, Any] | None = None
    pending_raw: bytes | None = None
    joined = False
    any_joined = False

    def flush() -> None:
        nonlocal pending, pending_raw, joined, any_joined
        if pending_raw is None:
            return
        if joined and pending is not None:
            out.append(b"data: " + json.dumps(pending, ensure_ascii=False).encode())
            any_joined = True
        else:
            out.append(pending_raw)
        pending = None
        pending_raw = None
        joined = False

    for frame in frames:
        obj = _text_object(frame)
        if obj is None:
            flush()
            out.append(frame)
            continue
        text = True
        if pending is not None and _same_event(pending, obj):
            pending["choices"][0]["delta"]["content"] += obj["choices"][0]["delta"]["content"]
            joined = True
            continue
        flush()
        pending = json.loads(json.dumps(obj))
        pending_raw = frame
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
    """One response. The reader groups parts that are already in hand; the caller takes whole frames."""

    open: ClassVar[int] = 0

    def __init__(self, parts: AsyncIterator[bytes]) -> None:
        self._source = parts
        self._buf = bytearray()
        self._out: list[bytes] = []
        self._event = asyncio.Event()
        self._closing = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self._pending: asyncio.Task[bytes | BaseException | _End] | None = None
        self._pending_at = 0.0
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

    async def _pull(self) -> bytes | BaseException | _End:
        try:
            return await anext(self._source)
        except StopAsyncIteration:
            return _END
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            return exc

    async def _take(self, limit: float | None) -> tuple[bytes | BaseException | _End, float]:
        if self._pending is None:
            self._pending_at = monotonic()
            self._pending = spawn(self._pull(), name="model_http.pieces.pull")
        try:
            if limit is None:
                got = await self._pending
            else:
                got = await asyncio.wait_for(asyncio.shield(self._pending), limit)
        except TimeoutError:
            raise _NotReady from None
        waited = monotonic() - self._pending_at
        self._pending = None
        return got, waited

    def _add(self, part: bytes) -> None:
        self._buf.extend(part)
        if _saw_end(part) or _saw_end(self._buf):
            self._end_seen = True

    def _keep(self, got: bytes | BaseException | _End) -> bool:
        """Store one read. False means the stream has ended or failed."""
        if isinstance(got, bytes):
            self._add(got)
            return True
        if isinstance(got, BaseException):
            self._error = got
        else:
            self._done = True
        return False

    async def _drain_ready(self) -> None:
        """Parts already in hand, with no further wait between them."""
        while not self._closing.is_set():
            try:
                got, _waited = await self._take(_ALREADY_S)
            except _NotReady:
                return
            if not self._keep(got):
                return

    async def _read(self) -> None:
        Pieces.open += 1
        try:
            while not self._done and self._error is None:
                got, waited = await self._take(None)
                if not self._keep(got):
                    return
                if (not self._closing.is_set() and self._text_out and not self._end_seen
                        and waited > _ALREADY_S):
                    with contextlib.suppress(TimeoutError):
                        await asyncio.wait_for(self._closing.wait(), pause())
                await self._drain_ready()
                self._event.set()
        finally:
            Pieces.open -= 1
            pending = self._pending
            self._pending = None
            if pending is not None and not pending.done():
                pending.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await pending
            self._event.set()


def pause() -> float:
    """How long to hold a read so text that is already on the way can leave as one piece."""
    return 0.2 if Pieces.open > _OPEN_FOR_A_LONGER_PAUSE else 0.1
