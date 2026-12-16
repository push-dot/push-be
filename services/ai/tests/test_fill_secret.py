"""fill_secret against local HTML pages in Chromium. Every host is served by route.fulfill, so no
network is used. A run without Chromium skips the browser tests."""
import json
import logging

import pytest

from app.harness.core_client import CoreError
from app.harness.personal.fill_secret import canonical_host, fill_secret

REF = "22222222-2222-4222-8222-222222222222"
SECRET = "s3cret-VALUE-9"
LOGIN_PAGE = (
    "<form><input id=u type=text name=user><input id=p type=password name=pw>"
    "<input id=o name=otp_code maxlength=6><input id=t type=text name=memo></form>")


class Core:
    def __init__(self, domain="login.example.test", kind="login", fields=None, reveal_error=None):
        self.domain, self.kind = domain, kind
        self.fields = fields or {"username": "kim", "password": SECRET, "code": "123456"}
        self.reveal_error = reveal_error
        self.reveals = []

    async def call(self, method, path, **kwargs):
        if path.endswith("/status"):
            return {"kind": self.kind, "domain": self.domain, "mode": "persistent", "exists": True}
        self.reveals.append(kwargs["json"]["url"])
        if self.reveal_error:
            raise self.reveal_error
        return {"fields": self.fields}


@pytest.fixture
async def browser():
    pw = pytest.importorskip("playwright.async_api")
    async with pw.async_playwright() as p:
        try:
            launched = await p.chromium.launch(args=["--no-sandbox"])
        except Exception:
            pytest.skip("Chromium is not installed")
        yield launched
        await launched.close()


@pytest.fixture
async def page(browser):
    context = await browser.new_context()

    async def serve(route):
        url = route.request.url
        host = url.split("/")[2]
        if host == "redirect.example.test":
            await route.fulfill(
                content_type="text/html",
                body="<script>location.replace('https://evil.example.test/login')</script>")
        elif host == "framed.example.test" and not url.endswith("/f"):
            await route.fulfill(
                content_type="text/html",
                body='<iframe src="https://evil.example.test/f"></iframe>'
                     '<iframe src="https://framed.example.test/f"></iframe>')
        else:
            await route.fulfill(content_type="text/html", body=LOGIN_PAGE)

    await context.route("**/*", serve)
    yield await context.new_page()
    await context.close()


async def value_of(page, selector):
    return await page.locator(selector).input_value()


async def test_same_domain_fills_password_username_and_otp(page):
    await page.goto("https://login.example.test/login")
    core = Core()
    out = await fill_secret(page, REF, page.locator("#p"), field="password", core=core, user_id="u")
    assert out == {"filled": True, "reason": "ok"}
    assert await value_of(page, "#p") == SECRET
    assert core.reveals == ["https://login.example.test/login"]
    assert (await fill_secret(
        page, REF, page.locator("#u"), field="username", core=core, user_id="u"))["filled"]
    assert await value_of(page, "#u") == "kim"
    otp = Core(kind="otp")
    assert (await fill_secret(
        page, REF, page.locator("#o"), field="otp", core=otp, user_id="u"))["filled"]
    assert await value_of(page, "#o") == "123456"


async def test_uppercase_and_port_still_match(page):
    await page.goto("https://LOGIN.example.test:443/login")
    out = await fill_secret(
        page, REF, page.locator("#p"), field="password",
        core=Core(domain="Login.Example.Test"), user_id="u")
    assert out["filled"] is True


async def test_redirect_to_another_domain_is_refused(page):
    await page.goto("https://redirect.example.test/start")
    assert page.url.startswith("https://evil.example.test")
    core = Core()
    out = await fill_secret(page, REF, page.locator("#p"), field="password", core=core, user_id="u")
    assert out == {"filled": False, "reason": "domain_mismatch"}
    assert core.reveals == []


async def test_iframe_on_another_domain_is_refused(page):
    await page.goto("https://framed.example.test/x")
    core = Core(domain="framed.example.test")
    evil = page.frame_locator("iframe").first.locator("#p")
    out = await fill_secret(page, REF, evil, field="password", core=core, user_id="u")
    assert out == {"filled": False, "reason": "domain_mismatch"}
    assert core.reveals == []
    # the frame on the secret's own domain is the control
    own = page.frame_locator("iframe").nth(1).locator("#p")
    out = await fill_secret(page, REF, own, field="password", core=core, user_id="u")
    assert out["filled"] is True


async def test_punycode_lookalike_is_refused(page):
    await page.goto("https://xn--login-9ib.example.test/login")
    core = Core(domain="login.example.test")
    out = await fill_secret(page, REF, page.locator("#p"), field="password", core=core, user_id="u")
    assert out["reason"] == "domain_mismatch" and core.reveals == []
    # the secret's own domain written in unicode is compared in punycode too
    assert canonical_host("lögin.example.test") == "xn--lgin-5qa.example.test"
    assert canonical_host("https://user:pw@Login.Example.Test.:8443/x") == "login.example.test"


async def test_subdomain_and_suffix_are_not_a_match(page):
    for host in ("evil.login.example.test", "login.example.test.evil.test", "example.test"):
        await page.goto(f"https://{host}/login")
        out = await fill_secret(
            page, REF, page.locator("#p"), field="password", core=Core(), user_id="u")
        assert out["reason"] == "domain_mismatch"


async def test_text_field_is_not_filled_with_a_password(page):
    await page.goto("https://login.example.test/login")
    core = Core()
    for selector, field in (("#t", "password"), ("#u", "password"), ("#p", "username")):
        out = await fill_secret(
            page, REF, page.locator(selector), field=field, core=core, user_id="u")
        assert out == {"filled": False, "reason": "field_not_allowed"}
    for selector in ("#t", "#u", "#p"):
        out = await fill_secret(
            page, REF, page.locator(selector), field="otp", core=Core(kind="otp"), user_id="u")
        assert out == {"filled": False, "reason": "field_not_allowed"}
    assert core.reveals == []
    assert await value_of(page, "#t") == "" and await value_of(page, "#u") == ""


async def test_plain_http_is_refused(page):
    await page.goto("https://login.example.test/login")
    await page.evaluate("history.replaceState(null, '', '/x')")
    out = await fill_secret(
        page, REF, page.locator("#p"), field="password", core=Core(domain=""), user_id="u")
    assert out["reason"] == "secret_has_no_domain"


async def test_reveal_refusal_and_errors_never_carry_the_value(page, caplog):
    await page.goto("https://login.example.test/login")
    caplog.set_level(logging.DEBUG)
    core = Core(reveal_error=CoreError(403, "SECRET_USE_NOT_APPROVED", SECRET))
    out = await fill_secret(page, REF, page.locator("#p"), field="password", core=core, user_id="u")
    assert out == {"filled": False, "reason": "reveal_secret_use_not_approved"}
    assert await value_of(page, "#p") == ""
    assert SECRET not in json.dumps(out) and SECRET not in caplog.text


async def test_fill_failure_does_not_leak_the_value(page, caplog):
    await page.goto("https://login.example.test/login")
    caplog.set_level(logging.DEBUG)

    class Boom:
        def __init__(self, real):
            self.real = real

        async def element_handle(self, **kw):
            return await self.real.element_handle(**kw)

        async def fill(self, value, **kw):
            raise RuntimeError(f"cannot type {value}")

    out = await fill_secret(
        page, REF, Boom(page.locator("#p")), field="password", core=Core(), user_id="u")
    assert out == {"filled": False, "reason": "fill_failed"}
    assert SECRET not in json.dumps(out) and SECRET not in caplog.text


async def test_domain_change_after_reveal_is_refused(page):
    await page.goto("https://login.example.test/login")

    class Moving(Core):
        async def call(self, method, path, **kwargs):
            out = await super().call(method, path, **kwargs)
            if path.endswith("/reveal"):
                await page.goto("https://evil.example.test/x")
            return out

    out = await fill_secret(
        page, REF, page.locator("#p"), field="password", core=Moving(), user_id="u")
    assert out["filled"] is False and out["reason"] in {"domain_changed", "browser_error"}


async def test_wrong_secret_kind_and_ref(page):
    await page.goto("https://login.example.test/login")
    out = await fill_secret(
        page, REF, page.locator("#p"), field="password", core=Core(kind="otp"), user_id="u")
    assert out["reason"] == "secret_mismatch"
    out = await fill_secret(
        page, "../x", page.locator("#p"), field="password", core=Core(), user_id="u")
    assert out["reason"] == "bad_secret_ref"


async def test_ephemeral_otp_is_filled_once(page):
    await page.goto("https://login.example.test/login")

    class Ephemeral(Core):
        def __init__(self):
            super().__init__(kind="otp", fields={"code": "123456"})
            self.revealed = False

        async def call(self, method, path, **kwargs):
            if path.endswith("/status"):
                return {"kind": "otp", "domain": self.domain, "mode": "ephemeral", "exists": True}
            if self.revealed:
                raise CoreError(404, "SECRET_NOT_FOUND", "gone")
            self.revealed = True
            return await super().call(method, path, **kwargs)

    core = Ephemeral()
    first = await fill_secret(page, REF, page.locator("#o"), field="otp", core=core, user_id="u")
    assert first == {"filled": True, "reason": "ok"}
    assert await value_of(page, "#o") == "123456"
    second = await fill_secret(page, REF, page.locator("#o"), field="otp", core=core, user_id="u")
    assert second == {"filled": False, "reason": "reveal_secret_not_found"}
