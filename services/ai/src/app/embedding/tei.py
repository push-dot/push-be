import asyncio
import os
from contextvars import ContextVar
from typing import Any

import httpx

from app.embedding.port import BATCH, batches
from app.framework import outgoing

_RETRY_AFTER_S = (0.5, 1, 2, 4)
_BUSY = (429, 503)
_SLOW_AFTER_S = (0.5, 1)
_gate: tuple[asyncio.AbstractEventLoop, asyncio.Semaphore] | None = None
# Set while a person waits for the answer: an unreachable server is then not asked again.
leave_unreachable: ContextVar[bool] = ContextVar("leave_unreachable", default=False)
# Set while something is being saved: a timed-out request is then tried again.
saving: ContextVar[bool] = ContextVar("saving", default=False)


def _number(name: str, default: int, most: int) -> int:
    value = os.environ.get(name, "").strip()
    return int(value) if value.isdecimal() and 1 <= int(value) <= most else default


def _places() -> asyncio.Semaphore:
    global _gate
    loop = asyncio.get_running_loop()
    if _gate is None or _gate[0] is not loop:
        # The server refuses requests above its limit, which all its callers share.
        _gate = (loop, asyncio.Semaphore(_number("EMBED_AT_ONCE", 3, 8)))
    return _gate[1]


class TeiEmbedder:
    def __init__(self, base_url: str, client: httpx.AsyncClient,
                 model: str = "BAAI/bge-m3", dim: int = 1024):
        self.base_url = base_url.rstrip("/")
        self.client = client
        self.model = model
        self.dim = dim

    async def embed(self, texts: list[str]) -> list[list[float]]:
        out: list[list[float]] = []
        for chunk in batches(texts, _number("EMBED_BATCH", BATCH, BATCH)):
            out.extend(await self._ask(
                {"inputs": chunk, "normalize": True, "truncate": True}))
        return out

    async def _ask(self, body: dict[str, Any]) -> list[list[float]]:
        waits = iter(_RETRY_AFTER_S)
        slow = iter(_SLOW_AFTER_S if saving.get() else ())
        while True:
            try:
                async with _places():
                    resp = await self.client.post(self.base_url + "/embed", json=outgoing.masked_body(body))
                if resp.status_code not in _BUSY or (wait := next(waits, None)) is None:
                    break
            except (httpx.NetworkError, httpx.ConnectTimeout, httpx.RemoteProtocolError):
                if leave_unreachable.get() or (wait := next(waits, None)) is None:
                    raise
            except (httpx.ReadTimeout, httpx.PoolTimeout):
                if (wait := next(slow, None)) is None:
                    raise
            await asyncio.sleep(wait)
        resp.raise_for_status()
        return resp.json()


class TeiReranker:
    def __init__(self, base_url: str, client: httpx.AsyncClient):
        self.base_url = base_url.rstrip("/")
        self.client = client

    async def rerank(self, query: str, texts: list[str]) -> list[float]:
        scores: list[float] = []
        for chunk in batches(texts):
            resp = await self.client.post(
                self.base_url + "/rerank", json=outgoing.masked_body({"query": query, "texts": chunk, "truncate": True}))
            resp.raise_for_status()
            part = [0.0] * len(chunk)
            for hit in resp.json():
                part[hit["index"]] = float(hit["score"])
            scores.extend(part)
        return scores
