from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

import httpx

from app.ingest.web_address import AllowHop, _assert_public, _url_host
from app.ingest.web_browser import RENDER_LIMIT_REASON, RenderLimit, _render_remote, _render_text
from app.ingest.web_http import _HTTP_TIMEOUT, _PinnedTransport, _read_page, page_headers
from app.ingest.web_robots import ROBOTS_REASON, RobotsDisallowed, _robots_allows

# httpx timeouts are per read; these cap a slow-drip server end to end.
_FETCH_DEADLINE = 25
_RENDER_DEADLINE = 60


@dataclass(frozen=True)
class Page:
    url: str  # where the text came from, after redirects
    text: str
    reason: str = ""  # why a page could not be read, when the site asked us not to


_MIN_TEXT = 1500


async def _with_render_fallback(url: str, text: str, is_html: bool,
                                render: Callable[[str], Awaitable[str]]) -> str:
    if not is_html or len(text) >= _MIN_TEXT:
        return text
    try:
        async with asyncio.timeout(_RENDER_DEADLINE):
            rendered = await render(url)
    except RenderLimit:
        raise
    except Exception:
        return text
    return rendered if len(rendered) > len(text) else text


async def fetch_page(url: str, *, allow_hop: AllowHop = None) -> Page:
    transport = _PinnedTransport()

    async with httpx.AsyncClient(transport=transport, headers=page_headers(),
                                 timeout=_HTTP_TIMEOUT) as client:
        async def check_hop(hop: str) -> None:
            ips = await _assert_public(hop)
            transport.pins.clear()
            transport.pins[_url_host(hop)] = ips
            if not await _robots_allows(client, hop):
                raise RobotsDisallowed(hop)

        try:
            async with asyncio.timeout(_FETCH_DEADLINE):
                url, text, is_html = await _read_page(client, url, check_hop, allow_hop)
        except RobotsDisallowed as denied:
            return Page(denied.url, "", ROBOTS_REASON)
        async def robots_ok(address: str) -> bool:
            # The client reaches only a host that was checked and pinned: without this the other
            # site's robots.txt is never read, and a missing one allows.
            try:
                transport.pins[_url_host(address)] = await _assert_public(address)
            except Exception:
                return False
            return await _robots_allows(client, address)

        landed: list[str] = []

        async def render(page: str) -> str:
            # app.browser loads the harness, which imports this module.
            from app.browser import worker_client

            if worker_client.enabled():
                return await _render_remote(page, allow_hop, robots_ok, landed)
            return await _render_text(page, allow_hop, robots_ok, landed)

        try:
            read = await _with_render_fallback(url, text, is_html, render)
            # The caller links the source: the address the words came from.
            return Page(landed[-1] if landed and read != text else url, read)
        except RenderLimit:
            return Page(url, text, RENDER_LIMIT_REASON)


async def fetch_page_text(url: str) -> str:
    page = await fetch_page(url)
    return page.text or page.reason
