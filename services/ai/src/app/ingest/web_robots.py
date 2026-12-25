"""Manners towards a site: its robots.txt and a pause between requests."""

from __future__ import annotations

import asyncio
import time
import urllib.robotparser

import httpx

from app.ingest.web_address import _url_host

_UA = "PushBot/1.0 (+https://push.devcyjoon.tech/bot)"
_ROBOTS_TIMEOUT = 5
_ROBOTS_MAX_BYTES = 100_000
_ROBOTS_TTL = 3600
_SITE_PAUSE_SECONDS = 2.0
ROBOTS_REASON = (
    "이 사이트는 자동으로 읽는 것을 허용하지 않아요. "
    "공고 내용을 복사해 붙여 넣어 주세요."
)


# host -> monotonic time of the last page request; host -> (expires, parsed robots or None).
_last_site_request: dict[str, float] = {}


_robots_cache: dict[str, tuple[float, urllib.robotparser.RobotFileParser | None]] = {}


class RobotsDisallowed(Exception):
    """robots.txt asked us not to read this URL. Nothing of it was fetched."""

    def __init__(self, url: str):
        super().__init__(url)
        self.url = url


async def _fetch_robots(
    client: httpx.AsyncClient, host: str
) -> urllib.robotparser.RobotFileParser | None:
    """robots.txt for one host. Missing or unreachable means allowed."""
    url = f"https://{host}/robots.txt"
    try:
        async with client.stream("GET", url, timeout=_ROBOTS_TIMEOUT) as r:
            if r.status_code != 200:
                return None
            buf = bytearray()
            async for chunk in r.aiter_bytes():
                buf += chunk
                if len(buf) >= _ROBOTS_MAX_BYTES:
                    break
    except Exception:
        return None
    parser = urllib.robotparser.RobotFileParser()
    parser.set_url(url)
    try:
        parser.parse(
            bytes(buf[:_ROBOTS_MAX_BYTES]).decode("utf-8", errors="replace").splitlines()
        )
    except Exception:
        return None
    return parser


async def _robots_allows(client: httpx.AsyncClient, url: str) -> bool:
    host = _url_host(url)
    now = time.monotonic()
    cached = _robots_cache.get(host)
    if cached is not None and cached[0] > now:
        parser = cached[1]
    else:
        parser = await _fetch_robots(client, host)
        _robots_cache[host] = (now + _ROBOTS_TTL, parser)
    return parser is None or parser.can_fetch("PushBot", url)


async def _pause_site(host: str) -> None:
    # shortcut: per-process only; a shared limiter (Redis) when more than one worker fetches
    now = time.monotonic()
    last = _last_site_request.get(host)
    if last is not None:
        wait = _SITE_PAUSE_SECONDS - (now - last)
        if wait > 0:
            await asyncio.sleep(wait)
    _last_site_request[host] = time.monotonic()
