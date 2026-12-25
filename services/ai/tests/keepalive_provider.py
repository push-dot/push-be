"""The fake provider of provider_turn over one connection for many requests, as the real one is."""

from __future__ import annotations

import asyncio
import json

from tests.provider_turn import Provider

# The next request on a connection that already answered gets no byte: the other side had closed it.
DROP = ("drop",)


class KeepAlive(Provider):
    def __init__(self, *script):
        super().__init__(*script)
        # (connection number, "GET /v1/key" or "POST ...", authorization header)
        self.requests: list[tuple[int, str, str]] = []
        self.connections = 0

    async def _serve(self, reader, writer):
        self.open.add(writer)
        self.connections += 1
        number = self.connections
        try:
            while True:
                head = (await reader.readuntil(b"\r\n\r\n")).decode()
                first, *lines = head.strip().split("\r\n")
                headers = {k.lower(): v.strip() for k, v in (x.split(":", 1) for x in lines)}
                body = await reader.readexactly(int(headers.get("content-length", 0)))
                self.requests.append(
                    (number, first.rsplit(" ", 1)[0], headers.get("authorization", "")))
                if first.startswith("GET"):
                    writer.write(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")
                    await writer.drain()
                    continue
                self.asked.append(json.loads(body))
                step = self.script.pop(0) if len(self.script) > 1 else self.script[0]
                if step == DROP:
                    return
                await self._answer(step, writer)
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()
            self.open.discard(writer)

    async def hang_up(self) -> None:
        """Close every idle connection, as a provider does after its own wait."""
        for writer in list(self.open):
            writer.close()
        await asyncio.sleep(0.05)
