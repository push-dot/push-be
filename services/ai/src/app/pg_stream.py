"""The byte streams to Postgres: TCP and the Neon WebSocket."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import Any

from app.pg_signin import _negotiate_tls


class ByteStream:
    async def readexactly(self, n: int) -> bytes:
        raise NotImplementedError

    async def write(self, data: bytes) -> None:
        raise NotImplementedError

    async def close(self) -> None:
        return None


class _ReaderStream(ByteStream):
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self._reader = reader
        self._writer = writer

    async def readexactly(self, n: int) -> bytes:
        return await self._reader.readexactly(n)

    async def write(self, data: bytes) -> None:
        self._writer.write(data)
        await self._writer.drain()

    async def close(self) -> None:
        self._writer.close()
        try:
            await self._writer.wait_closed()
        except OSError as exc:  # ssl.SSLError and the TLS shutdown timeout are OSError too
            logging.getLogger(__name__).debug(
                "database connection not closed cleanly: %s", type(exc).__name__)


class BufferedStream(ByteStream):
    """Byte stream over message-oriented sockets (Neon WebSocket frames)."""

    def __init__(self, recv: Callable[[], Awaitable[bytes | str]], send: Callable[[bytes], Awaitable[object]], close: Callable[[], Awaitable[object]]):
        self._recv = recv
        self._send = send
        self._close = close
        self._buf = bytearray()

    async def readexactly(self, n: int) -> bytes:
        while len(self._buf) < n:
            chunk = await self._recv()
            if not chunk:
                raise ConnectionError("database connection closed")
            if isinstance(chunk, str):
                chunk = chunk.encode()
            self._buf += chunk
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    async def write(self, data: bytes) -> None:
        await self._send(data)

    async def close(self) -> None:
        await self._close()


async def open_tcp_stream(dsn: dict[str, Any]) -> ByteStream:
    sock, ctx = await asyncio.to_thread(
        _negotiate_tls, dsn["host"], dsn["port"], dsn["sslmode"])
    kwargs: dict[str, Any] = {"sock": sock}
    if ctx is not None:
        kwargs["ssl"] = ctx
        kwargs["server_hostname"] = dsn["host"]
    # asyncio closes the socket if the handshake fails.
    reader, writer = await asyncio.open_connection(**kwargs)
    return _ReaderStream(reader, writer)


def websocket_url(dsn: dict[str, Any]) -> str:
    """Neon WebSocket endpoint. The host is whatever DATABASE_URL names."""
    return f"wss://{dsn['host']}/v2"


async def open_websocket_stream(dsn: dict[str, Any]) -> ByteStream:
    return await _open_python_websocket(websocket_url(dsn))


async def _open_python_websocket(url: str) -> ByteStream:
    import websockets

    ws = await websockets.connect(url, max_size=None, open_timeout=20)

    async def recv() -> bytes | str:
        return await ws.recv()

    async def send(data: bytes) -> None:
        await ws.send(data)

    async def close() -> None:
        await ws.close()

    return BufferedStream(recv, send, close)
