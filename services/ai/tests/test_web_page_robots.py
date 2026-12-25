from __future__ import annotations

import httpx
import pytest

from app.ingest import web_browser, web_http, web_page, web_robots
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
    assert seen == [("/robots.txt", web_robots._UA), ("/job", web_robots._UA)]
    assert web_robots._UA == "PushBot/1.0 (+https://push.devcyjoon.tech/bot)"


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
    assert page.reason == web_robots.ROBOTS_REASON
    assert await web_page.fetch_page_text(
        "https://jobs.example/private/job"
    ) == web_robots.ROBOTS_REASON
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

    monkeypatch.setattr(web_http, "_pause_site", no_pause)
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
    assert page.reason == web_robots.ROBOTS_REASON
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


def _browser_worker(monkeypatch, answers):
    """The Cloudflare browser is on; each /render call gets the next answer."""
    from app.browser import worker_client

    monkeypatch.setenv("BROWSER_BACKEND", "cloudflare")
    monkeypatch.setenv("BROWSER_WORKER_ORIGIN", "https://browser.test")
    monkeypatch.setenv("BROWSER_WORKER_HMAC_SECRET", "s")
    calls = []

    def handler(request):
        calls.append((request.url.path, request.read().decode()))
        status, body = answers.pop(0)
        return httpx.Response(status, json=body)

    monkeypatch.setattr(worker_client, "reader", lambda: worker_client.BrowserWorkerClient(
        "https://browser.test", "s", transport=httpx.MockTransport(handler)))
    return calls


def _short_page(monkeypatch, robots=""):
    _dns(monkeypatch, {"jobs.example": ["93.184.216.34"]})

    def handler(request):
        if request.url.path == "/robots.txt":
            return httpx.Response(200, text=robots)
        return httpx.Response(200, headers={"content-type": "text/html"}, text="<p>shell</p>")

    _pinned(monkeypatch, handler)


async def test_a_page_that_needs_javascript_is_read_by_the_browser_worker(monkeypatch):
    _short_page(monkeypatch)
    calls = _browser_worker(monkeypatch, [
        (200, {"url": "https://jobs.example/job", "text": "the  whole posting"})])
    page = await web_page.fetch_page("https://jobs.example/job")
    assert (page.text, page.reason) == ("the whole posting", "")
    assert calls == [("/render", '{"url":"https://jobs.example/job"}')]


async def test_robots_disallow_never_reaches_the_browser_worker(monkeypatch):
    _short_page(monkeypatch, "User-agent: *\nDisallow: /\n")
    calls = _browser_worker(monkeypatch, [])
    page = await web_page.fetch_page("https://jobs.example/job")
    assert (page.text, page.reason, calls) == ("", web_robots.ROBOTS_REASON, [])


async def test_a_script_move_to_a_disallowed_path_is_dropped(monkeypatch):
    _short_page(monkeypatch, "User-agent: *\nDisallow: /private\n")
    _browser_worker(monkeypatch, [
        (200, {"url": "https://jobs.example/private", "text": "a much longer private text"})])
    page = await web_page.fetch_page("https://jobs.example/job")
    assert "private" not in page.text


async def test_a_used_up_month_is_told_and_a_busy_browser_is_waited_for(monkeypatch):
    _short_page(monkeypatch)
    waits = []

    async def sleep(seconds):
        waits.append(seconds)

    monkeypatch.setattr(web_page.asyncio, "sleep", sleep)
    _browser_worker(monkeypatch, [
        (429, {"error": {"code": "BROWSER_BUSY"}}),
        (429, {"error": {"code": "BROWSER_MONTH_LIMIT"}})])
    page = await web_page.fetch_page("https://jobs.example/job")
    assert (page.text, page.reason) == ("shell", web_browser.RENDER_LIMIT_REASON)
    assert 3 in waits


async def test_the_browser_time_goes_to_the_user_of_the_running_turn(monkeypatch):
    from app.browser import worker_client
    from app.harness.status import Run, current_run

    seen = []

    def handler(request):
        seen.append((request.headers["x-push-browser-user"], request.read().decode()))
        return httpx.Response(200, json={})

    client = worker_client.BrowserWorkerClient("https://browser.test", "s", transport=httpx.MockTransport(handler))
    await client.render("https://jobs.example/job")
    token = current_run.set(Run(job_id="job-1", since="", announce=False, user_id="user-1"))
    try:
        await client.render("https://jobs.example/job")
        await client.close("user-1")
    finally:
        current_run.reset(token)
    assert seen == [
        (worker_client._PAGE_READER, '{"url":"https://jobs.example/job"}'),
        ("user-1", '{"url":"https://jobs.example/job","jobId":"job-1"}'),
        ("user-1", '{"jobId":"job-1"}'),
    ]
