"""The process's one Chromium and the site sessions open on it."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from typing import Any

from app.browser.site_session import SiteSession
from app.browser.site_state import _GOOGLE_HOST, _empty_state, _filter_state, _session_path
from app.config import site_writes_off
from app.framework.tasks import spawn
from app.harness.core_client import CoreError
from app.harness.personal.fill_secret import canonical_host

_IDLE_TTL = 300.0
_MAX_SESSIONS = 3
_GOTO_TIMEOUT_MS = 30000

_log = logging.getLogger(__name__)


class BrowserBusy(Exception):
    """The per-user or per-process session cap is reached."""


class SiteBrowser:
    """One lazily launched Chromium for the process, and the open sessions on it.

    Instantiate once per process and share it."""

    def __init__(self, *, idle_ttl: float = _IDLE_TTL, max_sessions: int = _MAX_SESSIONS):
        self._idle_ttl = idle_ttl
        self._max_sessions = max_sessions
        self._sessions: dict[str, SiteSession] = {}
        self._reserved: set[str] = set()
        self._browser: Any = None
        self._playwright: Any = None
        self._lock = asyncio.Lock()
        self._launch_lock = asyncio.Lock()
        self._reaper: asyncio.Task[None] | None = None

    async def _ensure_browser(self) -> Any:
        async with self._launch_lock:
            if self._browser is not None:
                return self._browser
            from playwright.async_api import async_playwright

            self._playwright = await async_playwright().start()
            try:
                self._browser = await self._playwright.chromium.launch(headless=True)
            except BaseException:
                await self._playwright.stop()
                self._playwright = None
                raise
            return self._browser

    async def _new_context(self, storage: dict[str, Any]) -> Any:
        browser = await self._ensure_browser()
        return await browser.new_context(storage_state=storage)

    async def _load(self, user_id: str, domain: str, core: Any) -> dict[str, Any]:
        if site_writes_off():
            return _empty_state()
        try:
            stored = await core.call("GET", _session_path(domain), user_id=user_id)
        except CoreError as err:
            if err.status == 404:
                return _empty_state()
            raise
        return _filter_state(stored, domain)

    async def open(self, user_id: str, domain: str, core: Any) -> SiteSession:
        """Open the site in a fresh context with the user's stored cookies."""
        host = canonical_host(domain)
        if host is None:
            raise ValueError("invalid site domain")
        if _GOOGLE_HOST.search(host):
            raise ValueError("a Google site is never opened")
        async with self._lock:
            if user_id in self._sessions or user_id in self._reserved:
                raise BrowserBusy("this user already has an open site session")
            if len(self._sessions) + len(self._reserved) >= self._max_sessions:
                raise BrowserBusy("too many open site sessions")
            self._reserved.add(user_id)
        try:
            storage = await self._load(user_id, host, core)
            context = await self._new_context(storage)
            try:
                page = await context.new_page()
                await page.goto(
                    f"https://{host}/", wait_until="domcontentloaded", timeout=_GOTO_TIMEOUT_MS
                )
            except BaseException:
                await context.close()
                raise
            session = SiteSession(
                self, user_id=user_id, domain=host, core=core, context=context, page=page
            )
        except BaseException:
            async with self._lock:
                self._reserved.discard(user_id)
            raise
        async with self._lock:
            self._sessions[user_id] = session
            self._reserved.discard(user_id)
        self._ensure_reaper()
        return session

    async def _drop(self, session: SiteSession) -> None:
        async with self._lock:
            if self._sessions.get(session.user_id) is session:
                del self._sessions[session.user_id]

    def session_of(self, user_id: str) -> SiteSession | None:
        """The user's open session, if any."""
        session = self._sessions.get(user_id)
        return session if session is not None and not session.closed else None

    def _ensure_reaper(self) -> None:
        if self._reaper is None or self._reaper.done():
            self._reaper = spawn(self._reap(), name="site_session.reap")

    def _reap_interval(self) -> float:
        return max(0.05, min(self._idle_ttl / 2, 60.0))

    async def _reap(self) -> None:
        while True:
            await asyncio.sleep(self._reap_interval())
            try:
                now = time.monotonic()
                async with self._lock:
                    idle = [
                        s for s in self._sessions.values() if now - s.last_used >= self._idle_ttl
                    ]
                for session in idle:
                    try:
                        await session.close()
                    except Exception:
                        _log.warning("idle site session close failed")
            except asyncio.CancelledError:
                raise
            except Exception:
                _log.warning("site session reaper iteration failed")

    async def close(self) -> None:
        """Close every session (saving each) and the process browser."""
        if self._reaper is not None:
            self._reaper.cancel()
            with contextlib.suppress(asyncio.CancelledError):  # cancelled just above
                await self._reaper
            self._reaper = None
        async with self._lock:
            sessions = list(self._sessions.values())
        for session in sessions:
            try:
                await session.close()
            except Exception:
                _log.warning("site session close failed")
        async with self._lock:
            self._sessions.clear()
        if self._browser is not None:
            await self._browser.close()
            self._browser = None
        if self._playwright is not None:
            await self._playwright.stop()
            self._playwright = None
