"""Site browser sessions against local HTML in Chromium. No network: every https host is served by
route.fulfill. A run without Chromium skips the browser tests."""

from __future__ import annotations

import asyncio
import base64

import pytest

from app.browser.site_browser import BrowserBusy, SiteBrowser
from app.browser.site_session import SiteSession
from app.harness.core_client import CoreError

DOMAIN = "shop.example.test"
PAGE = (
    "<html><body><p>Welcome back</p>"
    '<input id=pw type=password value="hunter2">'
    '<input id=otp name=otp_code maxlength=6 value="123456">'
    '<input id=cc autocomplete="cc-number" value="4111111111111111">'
    "<textarea id=note>textarea secret</textarea>"
    "</body></html>"
)


@pytest.fixture(autouse=True)
def writes_on(monkeypatch):
    """Development and staging: the Bot may log in and write on outside sites."""
    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.setenv("BOT_SITE_ACTIONS_ENABLED", "true")


class FakeCore:
    def __init__(self, stored=None, *, put_event: asyncio.Event | None = None):
        self.stored = stored
        self.put_event = put_event
        self.puts: list[dict] = []

    async def call(self, method, path, *, user_id, json=None, **kwargs):
        if method == "GET":
            if self.stored is None:
                raise CoreError(404, "SESSION_NOT_FOUND", "no stored session")
            return self.stored
        if method == "PUT":
            self.puts.append({"path": path, "user_id": user_id, "json": json})
            if self.put_event is not None:
                self.put_event.set()
            return {}
        raise AssertionError(method)


@pytest.fixture
async def site_browser():
    pytest.importorskip("playwright.async_api")
    browser = SiteBrowser()
    try:
        await browser._ensure_browser()
    except Exception:
        pytest.skip("Chromium is not installed")
    yield browser
    await browser.close()


@pytest.fixture
async def page(site_browser):
    context = await site_browser._new_context({"cookies": [], "origins": []})
    page = await context.new_page()
    yield page
    await context.close()


def session_for(site_browser, page, core=None, *, user_id="u1", domain=DOMAIN) -> SiteSession:
    return SiteSession(
        site_browser,
        user_id=user_id,
        domain=domain,
        core=core or FakeCore(),
        context=page.context,
        page=page,
    )


async def serve(context, body=PAGE):
    async def handler(route):
        await route.fulfill(status=200, content_type="text/html", body=body)

    await context.route("**/*", handler)


async def route_open(site_browser, monkeypatch, body=PAGE):
    """SiteBrowser.open goes to https://<domain>/, so serve every host locally."""
    original = site_browser._new_context

    async def routed(storage):
        context = await original(storage)
        await serve(context, body)
        return context

    monkeypatch.setattr(site_browser, "_new_context", routed)


async def pixel(page, jpeg: bytes, x: float, y: float) -> list[int]:
    encoded = base64.b64encode(jpeg).decode()
    return await page.evaluate(
        """async ({encoded, x, y}) => {
          const img = new Image();
          img.src = 'data:image/jpeg;base64,' + encoded;
          await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0);
          return Array.from(ctx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data);
        }""",
        {"encoded": encoded, "x": x, "y": y},
    )


async def test_google_domain_refused_before_any_browser():
    browser = SiteBrowser()
    for domain in ("google.com", "https://accounts.google.com/x", "google.co.kr", "www.google.com"):
        with pytest.raises(ValueError):
            await browser.open("u1", domain, FakeCore())
    assert browser._browser is None


async def test_open_loads_only_this_sites_cookies(site_browser, monkeypatch):
    core = FakeCore(
        {
            "cookies": [
                {"name": "sid", "value": "secret", "domain": DOMAIN, "path": "/"},
                {"name": "foreign", "value": "x", "domain": "evil.example.test", "path": "/"},
                {"name": "g", "value": "x", "domain": ".google.com", "path": "/"},
            ],
            "origins": [],
        }
    )
    await route_open(site_browser, monkeypatch)
    session = await site_browser.open("u1", f"https://{DOMAIN}/login", core)
    assert session.domain == DOMAIN
    assert session.on_site()
    cookies = await session._context.cookies()
    assert [c["name"] for c in cookies] == ["sid"]


async def test_caps_are_one_per_user_and_three_total(site_browser, monkeypatch):
    await route_open(site_browser, monkeypatch)
    await site_browser.open("u1", "a.example.test", FakeCore())
    with pytest.raises(BrowserBusy):
        await site_browser.open("u1", "b.example.test", FakeCore())
    await site_browser.open("u2", "b.example.test", FakeCore())
    await site_browser.open("u3", "c.example.test", FakeCore())
    with pytest.raises(BrowserBusy):
        await site_browser.open("u4", "d.example.test", FakeCore())
    await site_browser._sessions["u1"].close()
    assert (await site_browser.open("u4", "d.example.test", FakeCore())).on_site()


async def test_open_does_not_hold_the_lock_during_goto(site_browser, monkeypatch):
    entered = asyncio.Event()
    release = asyncio.Event()
    original = site_browser._new_context

    async def routed(storage):
        context = await original(storage)

        async def handler(route):
            if route.request.url.startswith("https://a.example.test/"):
                entered.set()
                await release.wait()
            await route.fulfill(status=200, content_type="text/html", body=PAGE)

        await context.route("**/*", handler)
        return context

    monkeypatch.setattr(site_browser, "_new_context", routed)
    first = asyncio.create_task(site_browser.open("u1", "a.example.test", FakeCore()))
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        second = await asyncio.wait_for(
            site_browser.open("u2", "b.example.test", FakeCore()), timeout=5
        )
        assert second.on_site()
        await site_browser.open("u3", "c.example.test", FakeCore())
        with pytest.raises(BrowserBusy):
            await site_browser.open("u4", "d.example.test", FakeCore())
        with pytest.raises(BrowserBusy):
            await site_browser.open("u1", "e.example.test", FakeCore())
    finally:
        release.set()
    assert (await asyncio.wait_for(first, timeout=5)).on_site()
    assert set(site_browser._sessions) == {"u1", "u2", "u3"}


async def test_concurrent_opens_share_one_chromium(site_browser, monkeypatch):
    await route_open(site_browser, monkeypatch)
    barrier = asyncio.Barrier(2)
    original_load = site_browser._load

    async def synced_load(user_id, domain, core):
        await barrier.wait()
        return await original_load(user_id, domain, core)

    monkeypatch.setattr(site_browser, "_load", synced_load)
    first, second = await asyncio.gather(
        site_browser.open("u1", "a.example.test", FakeCore()),
        site_browser.open("u2", "b.example.test", FakeCore()),
    )
    assert first._context.browser is second._context.browser


async def test_cancelled_open_releases_the_user(site_browser, monkeypatch):
    await route_open(site_browser, monkeypatch)
    started = asyncio.Event()
    release = asyncio.Event()
    original_load = site_browser._load

    async def blocking_load(user_id, domain, core):
        started.set()
        await release.wait()
        return await original_load(user_id, domain, core)

    monkeypatch.setattr(site_browser, "_load", blocking_load)
    task = asyncio.create_task(site_browser.open("u1", "a.example.test", FakeCore()))
    await asyncio.wait_for(started.wait(), timeout=5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert site_browser._reserved == set()

    monkeypatch.setattr(site_browser, "_load", original_load)
    session = await asyncio.wait_for(
        site_browser.open("u1", "a.example.test", FakeCore()), timeout=5
    )
    assert session.on_site()
    assert set(site_browser._sessions) == {"u1"}


async def test_save_filters_foreign_and_google_cookies_and_origins(site_browser):
    context = await site_browser._new_context({"cookies": [], "origins": []})
    await context.add_cookies(
        [
            {"name": "sid", "value": "secret", "domain": DOMAIN, "path": "/"},
            {"name": "sub", "value": "x", "domain": ".sub.shop.example.test", "path": "/"},
            {"name": "foreign", "value": "x", "domain": "evil.example.test", "path": "/"},
            {"name": "g", "value": "x", "domain": ".google.com", "path": "/"},
            {"name": "g2", "value": "x", "domain": "accounts.google.com", "path": "/"},
        ]
    )
    page = await context.new_page()
    await serve(context, "<html><body>ok</body></html>")
    for origin in (f"https://{DOMAIN}", "https://evil.example.test", f"http://{DOMAIN}"):
        await page.goto(origin + "/")
        await page.evaluate("localStorage.setItem('k', 'v')")
    core = FakeCore()
    session = session_for(site_browser, page, core)
    await session.save()

    assert len(core.puts) == 1
    put = core.puts[0]
    assert put["path"] == f"/api/v1/internal/vault/site-sessions/{DOMAIN}"
    assert put["user_id"] == "u1"
    assert {c["name"] for c in put["json"]["cookies"]} == {"sid", "sub"}
    assert [o["origin"] for o in put["json"]["origins"]] == [f"https://{DOMAIN}"]


async def test_screenshot_masks_password_and_otp_and_text_has_no_values(site_browser, page):
    await page.set_content(PAGE)
    session = session_for(site_browser, page)
    jpeg, text = await session.screenshot_for_ai()

    assert jpeg[:3] == b"\xff\xd8\xff"
    assert "Welcome back" in text
    assert "hunter2" not in text
    assert "123456" not in text
    assert "4111111111111111" not in text
    assert "textarea secret" not in text

    masked_ids = set()
    for locator in await session._mask_locators():
        masked_ids.update(await locator.evaluate_all("els => els.map(el => el.id)"))
    assert {"pw", "otp", "cc"} <= masked_ids

    for field_id in ("pw", "otp"):
        box = await page.locator(f"#{field_id}").bounding_box()
        red, green, blue, _alpha = await pixel(
            page, jpeg, box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
        )
        assert red > 200 and green < 80 and blue > 200, (field_id, red, green, blue)


async def test_mask_locators_reach_iframe_fields(site_browser, page):
    await page.set_content("<html><body><iframe></iframe></body></html>")
    await page.evaluate(
        """html => { document.querySelector('iframe').srcdoc = html; }""",
        '<input id=fp type=password value="hunter2">'
        '<input id=fo autocomplete="one-time-code" value="123456">',
    )
    for _ in range(100):
        if len(page.frames) > 1:
            break
        await asyncio.sleep(0.01)
    frame = page.frames[1]
    await frame.locator("#fp").wait_for()
    session = session_for(site_browser, page)
    masked_ids = set()
    for locator in await session._mask_locators():
        masked_ids.update(await locator.evaluate_all("els => els.map(el => el.id)"))
    assert {"fp", "fo"} <= masked_ids


async def test_blocker_detects_captcha_frames_and_text(site_browser, page):
    session = session_for(site_browser, page)
    await page.set_content(
        '<iframe src="https://www.google.com/recaptcha/api2/anchor?k=1"></iframe>'
    )
    assert await session.blocker() == "captcha"
    await page.set_content('<iframe src="https://hcaptcha.com/captcha/v1"></iframe>')
    assert await session.blocker() == "captcha"
    for text in ("보안문자를 입력하세요", "자동입력 방지", "I'm not a robot"):
        await page.set_content(f"<p>{text}</p>")
        assert await session.blocker() == "captcha"


async def test_blocker_extra_auth_only_without_a_fillable_field(site_browser, page):
    session = session_for(site_browser, page)
    await page.set_content("<p>2단계 인증이 필요합니다</p>")
    assert await session.blocker() == "extra_auth"
    await page.set_content("<p>본인 확인</p><input name=otp_code maxlength=6>")
    assert await session.blocker() is None
    await page.set_content("<p>추가 인증</p><input type=password>")
    assert await session.blocker() is None


async def test_blocker_extra_auth_on_a_google_top_host(site_browser, page):
    await serve(page.context, "<html><body>hi</body></html>")
    await page.goto("https://accounts.google.com/")
    session = session_for(site_browser, page)
    assert await session.blocker() == "extra_auth"


async def test_on_site_requires_https_and_the_site_host(site_browser, page):
    await serve(page.context)
    session = session_for(site_browser, page)
    await page.goto(f"https://{DOMAIN}/")
    assert session.on_site()
    await page.goto("https://sub.shop.example.test/")
    assert session.on_site()
    await page.goto("https://evil.example.test/")
    assert not session.on_site()
    await page.goto(f"http://{DOMAIN}/")
    assert not session.on_site()


async def test_production_reads_several_pages_and_keeps_no_cookie(site_browser, monkeypatch):
    monkeypatch.delenv("BOT_SITE_ACTIONS_ENABLED")
    core = FakeCore({"cookies": [{"name": "old", "value": "x", "domain": DOMAIN, "path": "/"}], "origins": []})
    await route_open(site_browser, monkeypatch)
    session = await site_browser.open("u1", DOMAIN, core)
    assert await session._context.cookies() == []
    await session._context.add_cookies([{"name": "sid", "value": "x", "domain": DOMAIN, "path": "/"}])
    for path in ("/a", "/b"):
        await session.page.goto(f"https://{DOMAIN}{path}")
        assert "Welcome back" in (await session.snapshot())["text"]
    assert [c["name"] for c in await session._context.cookies()] == ["sid"]
    await session.close()
    assert session.closed and core.puts == []


async def test_idle_close_saves_then_closes():
    pytest.importorskip("playwright.async_api")
    put_event = asyncio.Event()
    browser = SiteBrowser(idle_ttl=0.1)
    try:
        await browser._ensure_browser()
    except Exception:
        pytest.skip("Chromium is not installed")
    try:
        original = browser._new_context

        async def routed(storage):
            context = await original(storage)
            await serve(context)
            return context

        browser._new_context = routed
        core = FakeCore(put_event=put_event)
        session = await browser.open("u1", DOMAIN, core)
        await asyncio.wait_for(put_event.wait(), timeout=3)
        for _ in range(100):
            if session.closed:
                break
            await asyncio.sleep(0.01)
        assert session.closed
        assert core.puts[0]["path"].endswith("/" + DOMAIN)
        assert browser._sessions == {}
    finally:
        await browser.close()


async def test_form_state_and_screenshot_mask_rrn_and_account_labels(site_browser, page):
    await page.set_content(
        '<input id=rrn aria-label="주민등록번호" value="900101-1234567">'
        '<input id=acct aria-label="계좌번호" value="123-456-789">'
        '<input id=name aria-label="이름" value="홍길동">'
    )
    session = session_for(site_browser, page)
    form = await session.form_state()
    fields = {field["label"]: field for field in form["fields"]}
    assert fields["주민등록번호"]["kind"] == "secret"
    assert fields["주민등록번호"]["value"] == "••••"
    assert fields["주민등록번호"]["length"] == 14
    assert fields["계좌번호"]["kind"] == "secret"
    assert fields["이름"]["value"] == "홍길동"
    assert "900101" not in str(form) and "123-456-789" not in str(form)

    masked_ids = set()
    for locator in await session._mask_locators():
        masked_ids.update(await locator.evaluate_all("els => els.map(el => el.id)"))
    assert {"rrn", "acct"} <= masked_ids

    _jpeg, text = await session.screenshot_for_ai()
    assert "900101" not in text and "123-456-789" not in text
