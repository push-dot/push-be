"""The one HTTP client the model requests of a process go through, and its connection opened early.

It holds no key and no header of a request: the openai SDK adds those to each request.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import logging
import math
import os
import time
import urllib.request
import weakref
from collections.abc import AsyncIterator
from typing import Any

import httpx

from app.framework.model_pieces import Pieces
from app.framework.tasks import spawn

logger = logging.getLogger(__name__)

# The SDK's default is 5 seconds, so almost every turn of a person opened a new connection first.
KEEPALIVE_EXPIRY_S = 240
WARM_EVERY_S = 200
_WARM_TIMEOUT_S = 10
# The end of a finished answer is on its way; a stream cut in the middle waits this long, no more.
_REST_TIMEOUT_S = 0.25


def _event_stream(response: httpx.Response) -> bool:
    """A finished answer's own bytes. Anything encoded, or not a stream, is read as it arrived."""
    if response.status_code != 200:
        return False
    kind = response.headers.get("content-type", "")
    return kind.lower().startswith("text/event-stream") and "content-encoding" not in response.headers


class _ReadToEnd(httpx.AsyncByteStream):
    """The openai SDK stops reading a stream at `[DONE]`, and HTTP/1.1 can use a connection again
    only after the whole body: closing reads what is left first."""

    def __init__(self, stream: Any, *, pieces: bool = False) -> None:
        self._stream = stream
        parts = stream.__aiter__()
        self._pieces = Pieces(parts) if pieces else None
        self._parts = self._pieces if self._pieces is not None else parts

    async def __aiter__(self) -> AsyncIterator[bytes]:
        if self._pieces is None:
            async for part in self._parts:
                yield part
            return
        # `async for` would close the reader before the rest of the body is read.
        try:
            while True:
                yield await anext(self._parts)
        except StopAsyncIteration:
            return

    async def aclose(self) -> None:
        with contextlib.suppress(Exception):  # only the reuse of the connection goes
            if self._pieces is not None:
                await self._pieces.aclose(_REST_TIMEOUT_S)
            else:
                async with asyncio.timeout(_REST_TIMEOUT_S):
                    async for _ in self._parts:
                        pass
        await self._stream.aclose()


class _Transport(httpx.AsyncHTTPTransport):
    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        response = await super().handle_async_request(request)
        response.stream = _ReadToEnd(response.stream, pieces=_event_stream(response))
        return response


class _State:
    def __init__(self, client: Any) -> None:
        self.client = client
        self.warmed_at = -math.inf
        self.warming: asyncio.Task[None] | None = None


# A client's connections belong to the event loop that opened them.
_states: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, _State] = weakref.WeakKeyDictionary()


def _env_proxy() -> bool:
    """A proxy httpx would use. A no-proxy list is not one: it must not turn this client off."""
    if any(os.environ.get(name) for name in (
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")):
        return True
    try:
        return any(key != "no" for key in urllib.request.getproxies())
    except Exception:
        return False


def _build(timeout: float) -> Any:
    """What langchain_openai builds when none is given, with a longer keepalive."""
    import openai
    from langchain_openai.chat_models import _client_utils as sdk

    limits = httpx.Limits(
        max_connections=1000, max_keepalive_connections=400, keepalive_expiry=KEEPALIVE_EXPIRY_S)
    kwargs: dict[str, Any] = {
        "timeout": timeout, "verify": sdk._default_ssl_context(), "limits": limits}
    # With a proxy in the environment httpx picks the transport, as before.
    if not _env_proxy():
        kwargs["transport"] = _Transport(
            verify=kwargs["verify"], limits=limits,
            socket_options=list(sdk._resolve_socket_options(None)))
    return openai.DefaultAsyncHttpxClient(**kwargs)


def _state(timeout: float = 60) -> _State:
    loop = asyncio.get_running_loop()
    state = _states.get(loop)
    if state is None or state.client.is_closed:
        state = _states[loop] = _State(_build(timeout))
    return state


def shared_client(timeout: float) -> Any:
    """None outside an event loop: a model built there gets the SDK's own client."""
    if asyncio._get_running_loop() is None:
        return None
    return _state(timeout).client


def connection_open() -> bool:
    """Whether a request can leave now without opening a connection first."""
    pool = getattr(getattr(_state().client, "_transport", None), "_pool", None)
    return any(c.is_idle() and not c.has_expired() for c in getattr(pool, "connections", ()))


def warm_soon(permit: Any, key: str, base_url: str) -> None:
    """Open the connection beside the reads of a turn. The turn never waits for it."""
    try:
        state = _state()
        if (connection_open() or time.monotonic() - state.warmed_at < WARM_EVERY_S
                or (state.warming is not None and not state.warming.done())):
            return
        # A context of its own, so the permit read is not counted as a query of the turn.
        state.warming = spawn(
            _warm(state, permit, key, base_url), name="model_http.warm",
            context=contextvars.Context())
    except Exception:
        logger.debug("model connection not opened", exc_info=True)


async def _warm(state: _State, permit: Any, key: str, base_url: str) -> None:
    try:
        await permit.check()
        state.warmed_at = time.monotonic()
        # The key's own limits: free, no user and no text (queue/alerts.py reads it too).
        await state.client.get(
            base_url.rstrip("/") + "/key", headers={"authorization": f"Bearer {key}"},
            timeout=_WARM_TIMEOUT_S)
    except Exception:
        logger.debug("model connection not opened", exc_info=True)


async def aclose() -> None:
    state = _states.pop(asyncio.get_running_loop(), None)
    if state is None:
        return
    if state.warming is not None:
        state.warming.cancel()
        await asyncio.gather(state.warming, return_exceptions=True)
    await state.client.aclose()
