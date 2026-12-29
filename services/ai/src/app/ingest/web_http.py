"""Reading a page over HTTP, on the addresses that were checked."""

from __future__ import annotations

from typing import Any, cast
from urllib.parse import urljoin

import httpx

try:  # Pyodide (Cloudflare Workers) ships httpx without httpcore.
    import httpcore
    from httpcore._backends.auto import AutoBackend
except ImportError:  # pragma: no cover - Workers only
    httpcore = cast("Any", None)
    AutoBackend = None  # type: ignore[assignment,misc]  # the class is absent on Workers

from app.ingest.web_address import AllowHop, HopCheck, _url_host
from app.ingest.web_robots import _UA, _pause_site
from app.ingest.web_text import _MAX_TEXT, _html_to_text

# identity: a gzip bomb can inflate one 64 KB chunk far past _MAX_BYTES.
_HEADERS = {"User-Agent": _UA, "Accept-Language": "ko,en;q=0.8", "Accept-Encoding": "identity"}


def page_headers() -> dict[str, str]:
    from app.harness.reply_lang import turn_lang

    if turn_lang.get() == "en":
        return {**_HEADERS, "Accept-Language": "en,ko;q=0.8"}
    return _HEADERS
_MAX_BYTES = 1_000_000
_MAX_HOPS = 6
_HTTP_TIMEOUT = 15


class LeftSite(Exception):
    """A redirect led to a URL the caller's permission does not cover. Nothing of it was read."""

    def __init__(self, to: str):
        super().__init__(to)
        self.to = to


class _PinnedBackend:
    """Connects only to IPs validated for the host; never re-resolves DNS."""

    def __init__(self, pins: dict[str, list[str]]):
        self._pins = pins
        self._inner = AutoBackend()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    async def connect_tcp(self, host: str, port: int, timeout: float | None = None,  # noqa: ASYNC109 - httpcore's signature
                          local_address: str | None = None, socket_options: Any = None) -> Any:
        ips = self._pins.get(host.lower())
        if not ips:
            raise httpcore.ConnectError("host was not validated: " + host)
        err: Exception | None = None
        for ip in ips:
            try:
                return await self._inner.connect_tcp(
                    ip, port, timeout, local_address, socket_options)
            except Exception as e:
                err = e
        raise cast("Exception", err)


class _PinnedTransport(httpx.AsyncBaseTransport):
    def __init__(self) -> None:
        self.pins: dict[str, list[str]] = {}
        self._pool = httpcore.AsyncConnectionPool(
            network_backend=cast("Any", _PinnedBackend(self.pins)))

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        from httpx._transports.default import AsyncResponseStream, map_httpcore_exceptions
        req = httpcore.Request(
            method=request.method,
            url=httpcore.URL(
                scheme=request.url.raw_scheme,
                host=request.url.raw_host,
                port=request.url.port,
                target=request.url.raw_path),
            headers=request.headers.raw,
            content=request.stream,
            extensions=request.extensions)
        with map_httpcore_exceptions():
            resp = await self._pool.handle_async_request(req)
        return httpx.Response(
            status_code=resp.status, headers=resp.headers,
            stream=AsyncResponseStream(cast("Any", resp.stream)),
            extensions=resp.extensions)

    async def aclose(self) -> None:
        await self._pool.aclose()


async def _read_page(client: httpx.AsyncClient, url: str,
                     check_hop: HopCheck, allow_hop: AllowHop = None) -> tuple[str, str, bool]:
    """Follow redirects, checking every hop. Returns (final url, text, is_html)."""
    for _ in range(_MAX_HOPS):
        await check_hop(url)
        await _pause_site(_url_host(url))
        async with client.stream("GET", url) as r:
            if r.is_redirect and "location" in r.headers:
                url = urljoin(url, r.headers["location"])
                if allow_hop is not None and not allow_hop(url):
                    raise LeftSite(url)
                continue
            if r.status_code != 200:
                raise ValueError("http status " + str(r.status_code))
            ct = r.headers.get("content-type", "")
            if "text/html" not in ct and "text/plain" not in ct:
                raise ValueError("unsupported content type " + ct[:100])
            buf = bytearray()
            async for chunk in r.aiter_bytes():
                buf += chunk
                if len(buf) > _MAX_BYTES:
                    break
        body = _decode(bytes(buf), r.charset_encoding)
        if "text/plain" in ct:
            return url, body[:_MAX_TEXT], False
        return url, _html_to_text(body), True
    raise ValueError("too many redirects")


def _decode(data: bytes, charset: str | None) -> str:
    try:
        return data.decode(charset or "utf-8", errors="replace")
    except LookupError:  # unknown charset label from the server
        return data.decode("utf-8", errors="replace")
