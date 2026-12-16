"""Site browser model tools: a real Chromium for snapshot, fakes for the tool decisions."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.browser.site_session import SiteBrowser, SiteSession
from app.harness.personal import site_tools
from app.harness.personal.fill_secret import _PROPS
from app.harness.personal.site_tools import (
    SiteClickArgs,
    SiteCloseArgs,
    SiteFillSecretArgs,
    SiteOpenArgs,
)
from app.harness.personal.vault import SiteArg
from app.harness.tools import ToolContext

DOMAIN = "shop.example.test"
REF = "22222222-2222-4222-8222-222222222222"


class FakeCore:
    async def call(self, method, path, *, user_id, json=None, **kwargs):
        raise AssertionError(method)


class FakeBrowser:
    def __init__(self, session=None):
        self.session = session
        self.opened: list[tuple[str, str]] = []

    def session_of(self, user_id):
        return self.session

    async def open(self, user_id, domain, core):
        self.opened.append((user_id, domain))
        return self.session

    async def close(self):
        return None


class FakeLocator:
    def __init__(self, tag="button", props=None, on_click=None):
        self.tag = tag
        self.props = props or {}
        self.on_click = on_click
        self.clicks: list[int | None] = []

    async def evaluate(self, script, *args):
        if script == _PROPS:
            return self.props
        return self.tag

    async def click(self, **kwargs):
        self.clicks.append(kwargs.get("timeout"))
        if self.on_click is not None:
            self.on_click()


class FakePage:
    url = f"https://{DOMAIN}/"

    def __init__(self):
        self.waits: list[tuple[str, int | None]] = []

    async def wait_for_load_state(self, state, **kwargs):
        self.waits.append((state, kwargs.get("timeout")))


class FakeSession:
    def __init__(self, elements=(), *, on_site=True, blocker=None, page=None):
        self._elements = list(elements)
        self._on_site = on_site
        self._blocker = blocker
        self.page = page or FakePage()
        self.closed = False

    def element(self, i):
        if 0 <= i < len(self._elements):
            return self._elements[i]
        return None

    def on_site(self):
        return self._on_site

    async def blocker(self):
        return self._blocker

    async def snapshot(self):
        return {"url": self.page.url, "title": "", "text": "", "elements": []}

    async def close(self):
        self.closed = True


def ctx_of(core=None):
    return ToolContext(
        user_id="u1",
        company_id="co1",
        conversation_id="c1",
        job_id="j1",
        tool_call_id="t1",
        db=None,
        core=core or FakeCore(),
    )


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


async def test_snapshot_lists_elements_without_input_values(site_browser, page):
    await page.set_content(
        '<input type=password value="hunter2">'
        '<input name=user value="me@x.com">'
        "<button>로그인</button>"
        '<a href=/help>도움말</a>'
    )
    session = SiteSession(
        site_browser,
        user_id="u1",
        domain=DOMAIN,
        core=FakeCore(),
        context=page.context,
        page=page,
    )

    snap = await session.snapshot()
    blob = json.dumps(snap)

    assert "hunter2" not in blob
    assert "me@x.com" not in blob
    assert {("button", "로그인"), ("link", "도움말")} <= {
        (element["role"], element["label"]) for element in snap["elements"]
    }
    password = next(element for element in snap["elements"] if element.get("field") == "password")
    assert password["role"] == "input"
    assert session.element(password["i"]) is not None
    assert session.element(999) is None


@pytest.mark.parametrize("domain", ["google.com", "accounts.google.com", "http://"])
async def test_site_open_refuses_google_and_invalid(monkeypatch, domain):
    browser = FakeBrowser()
    monkeypatch.setattr(site_tools, "BROWSER", browser)

    result = await site_tools.site_open(ctx_of(), SiteOpenArgs(site=SiteArg(domain=domain)))

    assert result == {"status": "refused"}
    assert browser.opened == []


async def test_tools_without_session(monkeypatch):
    monkeypatch.setattr(site_tools, "BROWSER", FakeBrowser())
    ctx = ctx_of()

    assert await site_tools.site_click(ctx, SiteClickArgs(i=0)) == {"status": "no_session"}
    assert await site_tools.site_fill_secret(
        ctx, SiteFillSecretArgs(secret_ref=REF, i=0, field="password")
    ) == {"status": "no_session"}
    assert await site_tools.site_close(ctx, SiteCloseArgs()) == {"status": "no_session"}


async def test_site_click_rejects_input_and_missing_element(monkeypatch):
    session = FakeSession(elements=[FakeLocator(tag="input")])
    monkeypatch.setattr(site_tools, "BROWSER", FakeBrowser(session))
    ctx = ctx_of()

    assert await site_tools.site_click(ctx, SiteClickArgs(i=0)) == {"status": "bad_element"}
    assert await site_tools.site_click(ctx, SiteClickArgs(i=5)) == {"status": "bad_element"}


async def test_click_leaving_site_returns_no_page_data(monkeypatch):
    session = FakeSession()
    session._elements = [
        FakeLocator(on_click=lambda: setattr(session, "_on_site", False))
    ]
    monkeypatch.setattr(site_tools, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=0))

    assert result == {"status": "left_site"}


async def test_blocker_returns_only_status_and_reason():
    session = FakeSession(blocker="captcha")

    assert await site_tools._view(session) == {"status": "blocked", "reason": "captcha"}


async def test_site_fill_secret_uses_fill_secret(monkeypatch):
    locator = FakeLocator(
        tag="input",
        props={
            "tag": "input",
            "type": "password",
            "autocomplete": "",
            "inputmode": "",
            "maxlength": None,
            "name": "pw",
            "id": "pw",
            "disabled": False,
            "readonly": False,
        },
    )
    page = FakePage()
    session = FakeSession(elements=[locator], page=page)
    monkeypatch.setattr(site_tools, "BROWSER", FakeBrowser(session))
    calls = []

    async def fake_fill_secret(page_arg, secret_ref, target, **kwargs):
        calls.append((page_arg, secret_ref, target, kwargs))
        return {"filled": True, "reason": "ok"}

    monkeypatch.setattr(site_tools, "fill_secret", fake_fill_secret)
    core = FakeCore()

    result = await site_tools.site_fill_secret(
        ctx_of(core), SiteFillSecretArgs(secret_ref=REF, i=0, field="password")
    )

    assert result == {"filled": True, "reason": "ok"}
    assert len(calls) == 1
    page_arg, secret_ref, target, kwargs = calls[0]
    assert page_arg is page
    assert secret_ref == REF
    assert target is locator
    assert kwargs == {
        "field": "password",
        "core": core,
        "user_id": "u1",
        "company_id": "co1",
    }


def test_site_tools_registered_and_prompt_mentions_fill_secret():
    from app.harness.personal.tools import PERSONAL_TOOLS

    names = {tool.name for tool in PERSONAL_TOOLS}
    assert {"site_open", "site_click", "site_fill_secret", "site_close"} <= names

    prompt = (
        Path(__file__).resolve().parents[1] / "src/app/harness/personal/prompt.md"
    ).read_text()
    assert "site_fill_secret으로만 채우고" in prompt
