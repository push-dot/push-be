"""A page the browser opens may move on by script or meta refresh.

The address it moves to has its own robots.txt."""
from __future__ import annotations

import sys
from types import ModuleType, SimpleNamespace

import httpx
import pytest

from app.ingest import web_page
from tests.test_cov_ingest_web_page import _dns, _no_pause, _pinned

A, B = "https://a.example/job", "https://b.example/posting"
TEXT_OF_B = "the whole posting of site B"


def _browser(monkeypatch, *, moves: str, frame: bool = False, server: bool = False):
    """A browser whose page on A moves to `moves`.

    `server` is a redirect the guard is never asked about."""
    seen = []

    class Route:
        def __init__(self, url):
            main = SimpleNamespace(parent_frame=None)
            inner = SimpleNamespace(parent_frame=main)
            self.request = SimpleNamespace(
                url=url, is_navigation_request=lambda: True, frame=inner if frame else main)
            self.aborted = False

        async def continue_(self):
            seen.append("continue")

        async def abort(self):
            self.aborted = True
            seen.append("abort")

    class Page:
        url = A
        text = "a"

        async def route(self, _pattern, handler):
            self.guard = handler

        async def goto(self, _url, **_kwargs):
            route = Route(moves)
            if not server:
                await self.guard(route)
            if route.aborted:
                self.url, self.text = "chrome-error://chromewebdata/", ""
            elif not frame:
                self.url, self.text = moves, TEXT_OF_B

        async def wait_for_load_state(self, *_args, **_kwargs):
            return None

        async def evaluate(self, _expr):
            return self.text

    class Browser:
        async def new_page(self, **_kwargs):
            return Page()

        async def close(self):
            return None

    class Chromium:
        async def launch(self, **_kwargs):
            return Browser()

    class PW:
        async def __aenter__(self):
            return SimpleNamespace(chromium=Chromium())

        async def __aexit__(self, *_exc):
            return False

    module = ModuleType("playwright.async_api")
    module.async_playwright = lambda: PW()
    module.TimeoutError = TimeoutError
    monkeypatch.setitem(sys.modules, "playwright.async_api", module)
    return seen


def _sites(monkeypatch, *, b_refuses: bool):
    monkeypatch.delenv("BROWSER_BACKEND", raising=False)
    _dns(monkeypatch, {"a.example": ["93.184.216.34"], "b.example": ["93.184.216.35"]})
    _no_pause(monkeypatch)
    asked = []

    def handler(request):
        # Like the real transport, only a host that was checked and pinned can be reached.
        if request.url.host not in transport.pins:
            raise httpx.ConnectError("host was not validated")
        if request.url.path == "/robots.txt":
            asked.append(request.url.host)
            refuse = b_refuses and request.url.host == "b.example"
            return httpx.Response(200, text="User-agent: PushBot\nDisallow: /\n" if refuse else "")
        return httpx.Response(200, headers={"content-type": "text/html"}, text="<p>shell</p>")

    transport = _pinned(monkeypatch, handler)
    return asked


@pytest.mark.parametrize("server", [False, True])
async def test_a_move_to_a_site_that_refuses_gives_what_the_plain_read_gave(monkeypatch, server):
    asked = _sites(monkeypatch, b_refuses=True)
    _browser(monkeypatch, moves=B, server=server)
    page = await web_page.fetch_page(A)
    assert (page.url, page.text) == (A, "shell")
    assert asked == ["a.example", "b.example"]


async def test_a_move_to_a_site_that_allows_is_read_and_named(monkeypatch):
    _sites(monkeypatch, b_refuses=False)
    _browser(monkeypatch, moves=B)
    page = await web_page.fetch_page(A)
    assert (page.url, page.text) == (B, TEXT_OF_B)


async def test_the_address_of_a_frame_is_no_move_of_the_page(monkeypatch):
    asked = _sites(monkeypatch, b_refuses=True)
    seen = _browser(monkeypatch, moves=B, frame=True)
    await web_page.fetch_page(A)
    assert seen == ["continue"]
    assert asked == ["a.example"]
