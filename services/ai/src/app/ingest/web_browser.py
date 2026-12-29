"""Reading a page in a browser: the local one behind a checking proxy, or the remote one."""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any
from urllib.parse import urldefrag

from app.ingest.web_address import _PORTS, AllowHop, _assert_public_sync, _resolve_public
from app.ingest.web_robots import _UA
from app.ingest.web_text import _MAX_TEXT, _WS_RE

if TYPE_CHECKING:
    from playwright.async_api import Route

RENDER_LIMIT_REASON = (
    "이 페이지는 브라우저로 열어야 다 읽을 수 있는데, 이번 달 브라우저 사용 시간을 다 썼어요. "
    "다음 달에 다시 열 수 있어요. 지금은 내용을 복사해 붙여 넣어 주세요."
)
_CHROMIUM_ARGS = [
    # Chromium skips the proxy for loopback unless told otherwise.
    "--proxy-bypass-list=<-loopback>",
    # WebRTC UDP does not go through the proxy.
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
]
# Each render is a Chromium process; a few concurrent jobs must not OOM the worker.
_RENDER_SLOTS = asyncio.Semaphore(2)


async def _pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except (ConnectionError, asyncio.IncompleteReadError) as exc:
        # The normal end of a tunnel: one side hung up.
        logging.getLogger(__name__).debug("tunnel side ended: %s", type(exc).__name__)
        return
    finally:
        writer.close()


def _parse_connect_target(line: bytes) -> tuple[str, int] | None:
    try:
        target = line.split()[1].decode("ascii", "replace")
        if target.startswith("["):
            host, _, port = target[1:].partition("]:")
            return host, int(port)
        host, _, port = target.rpartition(":")
        return host, int(port)
    except (IndexError, ValueError):
        return None


async def _start_egress_proxy() -> tuple[asyncio.AbstractServer, int]:
    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            line = await asyncio.wait_for(reader.readline(), timeout=10)
            parsed = _parse_connect_target(line) if line.startswith(b"CONNECT ") else None
            while await reader.readline() not in (b"\r\n", b"\n", b""):
                pass
            if parsed is None:
                writer.write(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                await writer.drain()
                return
            host, port = parsed
            try:
                if port not in _PORTS:
                    raise ValueError("port not allowed")
                ips = await asyncio.to_thread(_resolve_public, host)
            except Exception:
                writer.write(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                await writer.drain()
                return
            remote = None
            for ip in ips:
                try:
                    remote = await asyncio.open_connection(ip, port)
                    break
                except OSError:
                    continue
            if remote is None:
                writer.write(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                await writer.drain()
                return
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await writer.drain()
            r2, w2 = remote
            await asyncio.gather(_pipe(reader, w2), _pipe(r2, writer))
        except Exception as exc:
            logging.getLogger(__name__).warning("tunnel failed: %s", type(exc).__name__)
        finally:
            writer.close()

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    return server, port


class RenderLimit(Exception):
    """The month's browser time is used up."""


async def _render_remote(url: str, allow_hop: AllowHop,
                         robots_ok: Callable[[str], Awaitable[bool]],
                         landed: list[str] | None = None) -> str:
    """The Cloudflare browser reads the page. It stays on the host we already checked, and the
    page it ended on must pass the same rules as every other hop."""
    from app.browser import worker_client

    client = worker_client.reader()
    for wait in (3, 6, 0):
        try:
            page = await client.render(url)
            break
        except worker_client.BrowserWorkerError as err:
            if err.code == "BROWSER_MONTH_LIMIT":
                raise RenderLimit from err
            if err.code != "BROWSER_BUSY" or not wait:
                raise
            await asyncio.sleep(wait)
    final = str(page.get("url") or "")
    if final != url and not ((allow_hop is None or allow_hop(final)) and await robots_ok(final)):
        return ""
    if final != url and landed is not None:
        landed.append(final)
    return _WS_RE.sub(" ", str(page.get("text") or "")).strip()[:_MAX_TEXT]


async def _render_text(url: str, allow_hop: AllowHop = None,
                       robots_ok: Callable[[str], Awaitable[bool]] | None = None,
                       landed: list[str] | None = None) -> str:
    """The local browser reads the page. An address the page itself moves on to (script, meta
    refresh, a redirect inside the browser) passes the same rules as every other hop; `landed`
    gets the one it ended on."""
    def moved(address: str) -> bool:
        return robots_ok is not None and urldefrag(address).url != urldefrag(url).url

    async def guard(route: Route) -> None:
        req_url = route.request.url
        if not req_url.startswith(("http://", "https://")):
            await route.continue_()
            return
        leaves = allow_hop is not None and not allow_hop(req_url)
        if leaves and route.request.is_navigation_request():
            await route.abort()
            return
        try:
            await asyncio.to_thread(_assert_public_sync, req_url)
        except Exception:
            await route.abort()
            return
        request = route.request
        # The main frame only: what a frame inside the page loads does not move the page.
        if (robots_ok is not None and request.is_navigation_request()
                and request.frame.parent_frame is None and moved(req_url)
                and not await robots_ok(req_url)):
            await route.abort()
            return
        await route.continue_()

    async def arrived(final: str) -> bool:
        # The guard is not asked about a redirect the browser follows: check the last address too.
        if robots_ok is None or not final.startswith("http") or not moved(final):
            return True
        if not ((allow_hop is None or allow_hop(final)) and await robots_ok(final)):
            return False
        if landed is not None:
            landed.append(final)
        return True

    async with _RENDER_SLOTS:
        if robots_ok is None:
            return await _render_with_browser(url, guard)
        return await _render_with_browser(url, guard, arrived)


async def _render_with_browser(
        url: str, guard: Callable[[Route], Awaitable[None]], arrived: Callable[[str], Awaitable[bool]] | None = None) -> str:
    from playwright.async_api import TimeoutError as PlaywrightTimeoutError
    from playwright.async_api import async_playwright

    proxy_server, proxy_port = await _start_egress_proxy()
    try:
        async with async_playwright() as p:
            args = list(_CHROMIUM_ARGS)
            if os.environ.get("PLAYWRIGHT_NO_SANDBOX") == "1":
                args += ["--no-sandbox", "--disable-dev-shm-usage"]
            launch: dict[str, Any] = {"proxy": {"server": f"http://127.0.0.1:{proxy_port}"},
                                      "args": args}
            browser = await p.chromium.launch(**launch)
            try:
                from app.harness.reply_lang import turn_lang

                locale = "en-US" if turn_lang.get() == "en" else "ko-KR"
                page = await browser.new_page(user_agent=_UA, locale=locale)
                await page.route("**/*", guard)
                await page.goto(url, wait_until="domcontentloaded", timeout=30000)
                try:
                    await page.wait_for_load_state("networkidle", timeout=10000)
                except PlaywrightTimeoutError:
                    logging.getLogger(__name__).info("page still loading, read as it is")
                text = await page.evaluate("document.body.innerText")
                if arrived is not None and not await arrived(page.url):
                    return ""
                return _WS_RE.sub(" ", text or "").strip()[:_MAX_TEXT]
            finally:
                await browser.close()
    finally:
        proxy_server.close()
        await proxy_server.wait_closed()
