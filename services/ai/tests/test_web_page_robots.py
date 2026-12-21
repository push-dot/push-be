from __future__ import annotations

import httpx
import pytest

from app.ingest import web_page
from tests.test_cov_ingest_web_page import _dns, _pinned


async def test_page_and_robots_requests_use_the_pushbot_user_agent(monkeypatch):
    _dns(monkeypatch, {"jobs.example": ["93.184.216.34"]})
    seen = []

    def handler(request):
        seen.append((request.url.path, request.headers.get("user-agent")))
        if request.url.path == "/robots.txt":
            return httpx.Response(404)
        return httpx.Response(200, headers={"content-type": "text/plain"}, text="ok")

    _pinned(monkeypatch, handler)
    assert await web_page.fetch_page_text("https://jobs.example/job") == "ok"
    assert seen == [("/robots.txt", web_page._UA), ("/job", web_page._UA)]
    assert web_page._UA == "PushBot/1.0 (+https://push.devcyjoon.tech/bot)"


async def test_robots_disallow_returns_the_reason_and_never_fetches_the_page(monkeypatch):
    _dns(monkeypatch, {"jobs.example": ["93.184.216.34"]})
    seen = []

    def handler(request):
        seen.append(request.url.path)
        if request.url.path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /private\n")
        return httpx.Response(200, headers={"content-type": "text/plain"}, text="secret")

    _pinned(monkeypatch, handler)
    page = await web_page.fetch_page("https://jobs.example/private/job")
    assert page.text == ""
    assert page.reason == web_page.ROBOTS_REASON
    assert await web_page.fetch_page_text(
        "https://jobs.example/private/job"
    ) == web_page.ROBOTS_REASON
    assert seen == ["/robots.txt"]


async def test_robots_404_allows_the_page(monkeypatch):
    _dns(monkeypatch, {"jobs.example": ["93.184.216.34"]})
    seen = []

    def handler(request):
        seen.append(request.url.path)
        if request.url.path == "/robots.txt":
            return httpx.Response(404)
        return httpx.Response(200, headers={"content-type": "text/plain"}, text="ok")

    _pinned(monkeypatch, handler)
    assert await web_page.fetch_page_text("https://jobs.example/job") == "ok"
    assert seen == ["/robots.txt", "/job"]


async def test_unreachable_robots_allows_the_page(monkeypatch):
    _dns(monkeypatch, {"jobs.example": ["93.184.216.34"]})

    def handler(request):
        if request.url.path == "/robots.txt":
            raise httpx.ConnectError("down")
        return httpx.Response(200, headers={"content-type": "text/plain"}, text="ok")

    _pinned(monkeypatch, handler)
    assert await web_page.fetch_page_text("https://jobs.example/job") == "ok"


async def test_robots_is_cached_per_host(monkeypatch):
    _dns(monkeypatch, {"jobs.example": ["93.184.216.34"]})
    seen = []

    def handler(request):
        seen.append(request.url.path)
        if request.url.path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /private\n")
        return httpx.Response(200, headers={"content-type": "text/plain"}, text="ok")

    _pinned(monkeypatch, handler)

    async def no_pause(_host):
        return None

    monkeypatch.setattr(web_page, "_pause_site", no_pause)
    assert await web_page.fetch_page_text("https://jobs.example/a") == "ok"
    assert await web_page.fetch_page_text("https://jobs.example/b") == "ok"
    assert seen.count("/robots.txt") == 1


async def test_redirect_hop_host_robots_is_checked(monkeypatch):
    _dns(monkeypatch, {
        "a.example": ["93.184.216.34"],
        "b.example": ["93.184.216.35"],
    })
    seen = []

    def handler(request):
        seen.append((request.url.host, request.url.path))
        if request.url.path == "/robots.txt":
            if request.url.host == "b.example":
                return httpx.Response(200, text="User-agent: *\nDisallow: /\n")
            return httpx.Response(404)
        if request.url.host == "a.example":
            return httpx.Response(302, headers={"location": "https://b.example/final"})
        return httpx.Response(200, headers={"content-type": "text/plain"}, text="secret")

    _pinned(monkeypatch, handler)
    page = await web_page.fetch_page("https://a.example/start")
    assert page.text == ""
    assert page.reason == web_page.ROBOTS_REASON
    assert ("b.example", "/final") not in seen


async def test_second_fetch_to_one_host_waits_about_two_seconds(monkeypatch):
    _dns(monkeypatch, {"jobs.example": ["93.184.216.34"]})

    def handler(request):
        if request.url.path == "/robots.txt":
            return httpx.Response(404)
        return httpx.Response(200, headers={"content-type": "text/plain"}, text="ok")

    _pinned(monkeypatch, handler)
    slept = []

    async def fake_sleep(seconds):
        slept.append(seconds)

    monkeypatch.setattr(web_page.asyncio, "sleep", fake_sleep)
    assert await web_page.fetch_page_text("https://jobs.example/a") == "ok"
    assert await web_page.fetch_page_text("https://jobs.example/b") == "ok"
    assert len(slept) == 1
    assert slept[0] == pytest.approx(2.0, abs=0.2)
