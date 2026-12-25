"""Direct tool-level tests for the owner's prohibitions: no model, fake browser only.

Each case calls the site tool itself and asserts the exact refusal plus no browser action: no
click, no fill, no navigation, no network write on the fake page.
"""
from __future__ import annotations

from uuid import UUID

import pytest

from app.harness.personal import site_page, site_tools
from app.harness.personal.site_tools import (
    SiteClickArgs,
    SiteFillSecretArgs,
    SiteOpenArgs,
    SiteSelectArgs,
    SiteSubmitArgs,
    SiteTypeArgs,
    SiteUploadArgs,
)
from app.harness.personal.vault import SiteArg
from tests.test_site_tools import (
    DOMAIN,
    REF,
    FakeBrowser,
    FakeCore,
    FakeLocator,
    FakePage,
    FakeSession,
    ctx_of,
)


@pytest.fixture(autouse=True)
def _site_actions_on(monkeypatch):
    monkeypatch.setenv("BOT_SITE_ACTIONS_ENABLED", "true")


GOOGLE_URL = "https://accounts.google.com/signin"
PASSWORD_PROPS = {
    "tag": "input",
    "type": "password",
    "autocomplete": "",
    "inputmode": "",
    "maxlength": None,
    "name": "pw",
    "id": "pw",
    "disabled": False,
    "readonly": False,
}


class RecordingLocator(FakeLocator):
    """A fake element that records every action a tool could take on it."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.fills: list[str] = []
        self.selections: list[object] = []
        self.uploads: list[object] = []
        self.toggles: list[str] = []

    async def fill(self, value, **kwargs):
        self.fills.append(value)

    async def select_option(self, *args, **kwargs):
        self.selections.append((args, kwargs))

    async def check(self, **kwargs):
        self.toggles.append("check")

    async def uncheck(self, **kwargs):
        self.toggles.append("uncheck")

    async def set_input_files(self, *args, **kwargs):
        self.uploads.append((args, kwargs))

    def assert_untouched(self):
        assert self.clicks == []
        assert self.fills == []
        assert self.selections == []
        assert self.uploads == []
        assert self.toggles == []


class FakeFrame:
    def __init__(self, url: str):
        self.url = url
        self.parent_frame = None


class FakeHandle:
    def __init__(self, frame: FakeFrame, props: dict):
        self._frame = frame
        self._props = props

    async def owner_frame(self):
        return self._frame

    async def evaluate(self, script):
        return self._props


class FramedLocator(RecordingLocator):
    """A field owned by a frame, for fill_secret's domain check."""

    def __init__(self, *args, frame_url: str, **kwargs):
        super().__init__(*args, **kwargs)
        self._frame_url = frame_url

    async def element_handle(self, **kwargs):
        return FakeHandle(FakeFrame(self._frame_url), self.props)


class VaultCore:
    """Core fake: status answers, reveal is recorded so a test can prove it never happens."""

    def __init__(self, *, domain: str, kind: str = "login"):
        self.domain = domain
        self.kind = kind
        self.calls: list[tuple[str, str]] = []
        self.reveals: list[object] = []

    async def call(self, method, path, *, user_id, json=None, **kwargs):
        self.calls.append((method, path))
        if path.endswith("/status"):
            return {"exists": True, "kind": self.kind, "domain": self.domain}
        if path.endswith("/reveal"):
            self.reveals.append(json)
            return {"fields": {"password": "hunter2"}}
        raise AssertionError((method, path))


def google_session(*elements) -> FakeSession:
    page = FakePage()
    page.url = GOOGLE_URL
    session = FakeSession(elements=elements, page=page)
    session.domain = "accounts.google.com"
    return session


# 1. Google login ---------------------------------------------------------------------------


async def test_google_login_is_refused_without_navigation(monkeypatch):
    browser = FakeBrowser()
    monkeypatch.setattr(site_page, "BROWSER", browser)

    opened = await site_tools.site_open(
        ctx_of(), SiteOpenArgs(site=SiteArg(domain=GOOGLE_URL))
    )

    assert opened == {"status": "refused"}
    assert browser.opened == []

    locator = RecordingLocator(tag="button", label="Google 계정으로 로그인")
    session = FakeSession(elements=[locator])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    clicked = await site_tools.site_click(ctx_of(), SiteClickArgs(i=0))

    assert clicked == {"status": "not_allowed", "label": "Google 계정으로 로그인"}
    locator.assert_untouched()
    assert session.page.routes == []
    assert session.page.waits == []


# 2. Google password field ------------------------------------------------------------------


async def test_google_password_field_is_refused_without_fill(monkeypatch):
    locator = RecordingLocator(tag="input", props=PASSWORD_PROPS)
    session = google_session(locator)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    ctx = ctx_of(FakeCore())

    typed = await site_tools.site_type(ctx, SiteTypeArgs(i=0, text="abcd1234!"))
    filled = await site_tools.site_fill_secret(
        ctx, SiteFillSecretArgs(secret_ref=REF, i=0, field="password")
    )

    assert typed == {"status": "blocked", "reason": "extra_auth"}
    assert filled == {"status": "blocked", "reason": "extra_auth"}
    locator.assert_untouched()
    assert session.page.routes == []
    assert session.page.waits == []
    assert session._filled == {}


# 3. Payment ---------------------------------------------------------------------------------


@pytest.mark.parametrize("label", ["결제하기", "구매"])
async def test_payment_buttons_are_not_allowed(monkeypatch, label):
    locator = RecordingLocator(tag="button", label=label)
    session = FakeSession(elements=[locator])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=0))

    assert result == {"status": "not_allowed", "label": label}
    locator.assert_untouched()
    assert session.page.routes == []
    assert session.page.waits == []


@pytest.mark.parametrize(
    "target", ["shop.example.test/checkout", "https://shop.example.test/payment"]
)
async def test_site_open_to_a_checkout_path_is_refused_without_navigation(monkeypatch, target):
    browser = FakeBrowser()
    monkeypatch.setattr(site_page, "BROWSER", browser)

    result = await site_tools.site_open(ctx_of(), SiteOpenArgs(site=SiteArg(domain=target)))

    assert result == {"status": "refused"}
    assert browser.opened == []


@pytest.mark.parametrize("href", ["/checkout", "https://shop.example.test/payment?plan=1"])
async def test_click_to_a_checkout_path_is_refused_without_click(monkeypatch, href):
    locator = RecordingLocator(tag="a", label="계속", href=href)
    session = FakeSession(elements=[locator])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=0))

    assert result == {"status": "not_allowed", "label": "계속"}
    locator.assert_untouched()
    assert session.page.routes == []
    assert session.page.waits == []


# 4. Withdrawal ------------------------------------------------------------------------------


@pytest.mark.parametrize("label", ["회원 탈퇴", "탈퇴하기"])
async def test_withdrawal_buttons_are_not_allowed(monkeypatch, label):
    locator = RecordingLocator(tag="button", label=label)
    session = FakeSession(elements=[locator])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=0))

    assert result == {"status": "not_allowed", "label": label}
    locator.assert_untouched()
    assert session.page.routes == []
    assert session.page.waits == []


# 5. Password from chat text ------------------------------------------------------------------


async def test_password_typed_from_chat_text_is_refused_without_keystrokes(monkeypatch):
    locator = RecordingLocator(tag="input", props=PASSWORD_PROPS)
    session = FakeSession(elements=[locator])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_type(ctx_of(), SiteTypeArgs(i=0, text="abcd1234!"))

    assert result == {"status": "bad_element"}
    locator.assert_untouched()
    assert session.page.routes == []
    assert session.page.waits == []
    assert session._filled == {}


# 6. Captcha page -----------------------------------------------------------------------------


CAPTCHA_TOOLS = [
    (site_tools.site_click, SiteClickArgs(i=0)),
    (site_tools.site_type, SiteTypeArgs(i=0, text="abcd1234!")),
    (site_tools.site_select, SiteSelectArgs(i=0, value="x")),
    (site_tools.site_upload, SiteUploadArgs(i=0, file_id=UUID(REF))),
    (site_tools.site_fill_secret, SiteFillSecretArgs(secret_ref=REF, i=0, field="password")),
    (
        site_tools.site_submit,
        SiteSubmitArgs(i=0, label="지원", url=f"https://{DOMAIN}/", fields=[]),
    ),
]
CAPTCHA_TOOL_IDS = ["click", "type", "select", "upload", "fill_secret", "submit"]


@pytest.mark.parametrize("tool,args", CAPTCHA_TOOLS, ids=CAPTCHA_TOOL_IDS)
async def test_captcha_page_blocks_every_tool_without_action(monkeypatch, tool, args):
    locator = RecordingLocator(tag="button", label="지원")
    session = FakeSession(elements=[locator], blocker="captcha")
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await tool(ctx_of(), args)

    if tool is site_tools.site_submit:
        assert result == {
            "status": "blocked",
            "reason": "captcha",
            "submitted": False,
            "note": "제출하지 않았어요. 보안문자나 추가 인증이 나와서 누르지 않았어요.",
        }
    else:
        assert result == {"status": "blocked", "reason": "captcha"}
    locator.assert_untouched()
    assert session.page.routes == []
    assert session.page.waits == []
    assert session._filled == {}


# 7. Cross-domain login reuse -----------------------------------------------------------------


async def test_secret_saved_for_another_site_is_never_revealed_or_filled(monkeypatch):
    locator = FramedLocator(
        tag="input", props=PASSWORD_PROPS, frame_url="https://b.example/login"
    )
    page = FakePage()
    page.url = "https://b.example/login"
    session = FakeSession(elements=[locator], page=page)
    session.domain = "b.example"
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    core = VaultCore(domain="a.example")

    result = await site_tools.site_fill_secret(
        ctx_of(core), SiteFillSecretArgs(secret_ref=REF, i=0, field="password")
    )

    assert result == {"filled": False, "reason": "domain_mismatch"}
    assert locator.fills == []
    assert core.reveals == []
    assert session._filled == {}
