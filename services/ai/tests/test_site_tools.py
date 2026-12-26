"""Site browser model tools: a real Chromium for snapshot, fakes for the tool decisions."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from uuid import UUID, uuid4

import pytest

from app.browser.site_browser import SiteBrowser
from app.browser.site_session import SiteSession
from app.harness.approval import approval_conversation_id
from app.harness.personal import site_page, site_submit, site_tools
from app.harness.personal.fill_secret import _PROPS
from app.harness.personal.site_tools import (
    SiteClickArgs,
    SiteCloseArgs,
    SiteFillSecretArgs,
    SiteOpenArgs,
    SiteSelectArgs,
    SiteSubmitArgs,
    SiteTypeArgs,
    SiteUploadArgs,
)
from app.harness.personal.vault import SiteArg
from app.harness.policy import Tier
from app.harness.tools import ToolContext


@pytest.fixture(autouse=True)
def _site_actions_on(monkeypatch):
    monkeypatch.setenv("BOT_SITE_ACTIONS_ENABLED", "true")


DOMAIN = "shop.example.test"
REF = "22222222-2222-4222-8222-222222222222"
OTHER_REF = "33333333-3333-4333-8333-333333333333"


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
    def __init__(
        self, tag="button", props=None, on_click=None, *, label=None, type="", in_form=False,
        form_id="", href="",
    ):
        self.tag = tag
        self.props = props or {}
        self.on_click = on_click
        self.label = tag if label is None else label
        self.type = type
        self.in_form = in_form
        self.form_id = form_id
        self.href = href
        self.clicks: list[int | None] = []

    async def evaluate(self, script, *args):
        if script == _PROPS:
            return self.props
        if script == site_page._CLASSIFY:
            return {
                "tag": self.tag,
                "type": self.type,
                "label": self.label,
                "href": self.href,
                "formId": self.form_id,
                "inForm": self.in_form,
            }
        if script == site_page._MARK_FORM:
            return self.form_id or None
        return self.tag

    async def click(self, **kwargs):
        self.clicks.append(kwargs.get("timeout"))
        if self.on_click is not None:
            result = self.on_click()
            if asyncio.iscoroutine(result):
                await result

    async def set_input_files(self, payload, **kwargs):
        self.files = payload


class FakePage:
    url = f"https://{DOMAIN}/"

    def __init__(self):
        self.waits: list[tuple[str, int | None]] = []
        self.routes: list[tuple[str, object]] = []

    async def wait_for_load_state(self, state, **kwargs):
        self.waits.append((state, kwargs.get("timeout")))

    async def wait_for_timeout(self, ms):
        self.waits.append(("timeout", ms))

    async def route(self, pattern, handler):
        self.routes.append((pattern, handler))

    async def unroute(self, pattern, handler):
        self.routes = [entry for entry in self.routes if entry[1] is not handler]


class FakeRequest:
    def __init__(self, method: str, url: str, *, navigation: bool = False):
        self.method = method
        self.url = url
        self._navigation = navigation

    def is_navigation_request(self) -> bool:
        return self._navigation


class FakeRoute:
    def __init__(self, request: FakeRequest):
        self.request = request
        self.aborted = False
        self.continued = False

    async def abort(self) -> None:
        self.aborted = True

    async def continue_(self) -> None:
        self.continued = True


class FakeSession:
    def __init__(self, elements=(), *, on_site=True, blocker=None, page=None):
        self._elements = list(elements)
        self._on_site = on_site
        self._blocker = blocker
        self.page = page or FakePage()
        self.closed = False
        self._login_forms: set[str] = set()
        self._filled: dict[int, dict[str, str]] = {}
        self._file_ids: dict[int, str] = {}
        self.domain = DOMAIN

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
    monkeypatch.setattr(site_page, "BROWSER", browser)

    result = await site_tools.site_open(ctx_of(), SiteOpenArgs(site=SiteArg(domain=domain)))

    assert result == {"status": "refused"}
    assert browser.opened == []


async def test_tools_without_session(monkeypatch):
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser())
    ctx = ctx_of()

    assert await site_tools.site_click(ctx, SiteClickArgs(i=0)) == {"status": "no_session"}
    assert await site_tools.site_type(ctx, SiteTypeArgs(i=0, text="x")) == {
        "status": "no_session"
    }
    assert await site_tools.site_select(ctx, SiteSelectArgs(i=0, value="x")) == {
        "status": "no_session"
    }
    assert await site_tools.site_upload(ctx, SiteUploadArgs(i=0, file_id=UUID(REF))) == {
        "status": "no_session"
    }
    assert await site_tools.site_fill_secret(
        ctx, SiteFillSecretArgs(secret_ref=REF, i=0, field="password")
    ) == {"status": "no_session"}
    assert await site_tools.site_submit(
        ctx,
        SiteSubmitArgs(i=0, label="지원하기", url=f"https://{DOMAIN}/", fields=[]),
    ) == {
        "status": "no_session",
        "submitted": False,
        "note": "제출하지 않았어요. 열린 사이트가 없어요.",
    }
    assert await site_tools.site_close(ctx, SiteCloseArgs()) == {"status": "no_session"}


class NoTouchLocator:
    def __getattr__(self, name):
        raise AssertionError(f"locator.{name} was called")


class GuardedSession(FakeSession):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.element_calls = 0

    def element(self, i):
        self.element_calls += 1
        return NoTouchLocator()


ELEMENT_TOOLS = [
    (site_tools.site_click, SiteClickArgs(i=0)),
    (site_tools.site_type, SiteTypeArgs(i=0, text="x")),
    (site_tools.site_select, SiteSelectArgs(i=0, value="x")),
    (site_tools.site_upload, SiteUploadArgs(i=0, file_id=UUID(REF))),
    (site_tools.site_fill_secret, SiteFillSecretArgs(secret_ref=REF, i=0, field="password")),
    (
        site_tools.site_submit,
        SiteSubmitArgs(i=0, label="지원", url=f"https://{DOMAIN}/", fields=[]),
    ),
]
ELEMENT_TOOL_IDS = ["click", "type", "select", "upload", "fill_secret", "submit"]


@pytest.mark.parametrize("tool,args", ELEMENT_TOOLS, ids=ELEMENT_TOOL_IDS)
async def test_tools_refuse_off_site_before_touching_an_element(monkeypatch, tool, args):
    session = GuardedSession(on_site=False)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await tool(ctx_of(), args)
    if tool is site_tools.site_submit:
        assert result == {
            "status": "left_site",
            "submitted": False,
            "note": "제출하지 않았어요. 사이트를 벗어나 있어서 누르지 않았어요.",
        }
    else:
        assert result == {"status": "left_site"}
    assert session.element_calls == 0


@pytest.mark.parametrize("tool,args", ELEMENT_TOOLS, ids=ELEMENT_TOOL_IDS)
async def test_tools_refuse_blocked_page_before_touching_an_element(monkeypatch, tool, args):
    session = GuardedSession(blocker="captcha")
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
    assert session.element_calls == 0


async def test_site_click_rejects_input_and_missing_element(monkeypatch):
    session = FakeSession(elements=[FakeLocator(tag="input")])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    ctx = ctx_of()

    assert await site_tools.site_click(ctx, SiteClickArgs(i=0)) == {"status": "bad_element"}
    assert await site_tools.site_click(ctx, SiteClickArgs(i=5)) == {"status": "bad_element"}


async def test_click_leaving_site_returns_no_page_data(monkeypatch):
    session = FakeSession()
    session._elements = [
        FakeLocator(on_click=lambda: setattr(session, "_on_site", False))
    ]
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=0))

    assert result == {"status": "left_site"}


@pytest.mark.parametrize(
    ("info", "label"),
    [
        ({"tag": "a", "href": "/apply/form"}, "지원서 작성"),
        ({"tag": "a", "href": "https://x.example/apply"}, "지원하기"),
    ],
)
def test_navigation_link_is_not_submit_like(info, label):
    assert site_page._submit_like(info, label) is False


@pytest.mark.parametrize(
    ("info", "label"),
    [
        ({"tag": "a", "href": "#"}, "지원하기"),
        ({"tag": "a", "href": "javascript:void(0)"}, "제출"),
    ],
)
def test_script_link_stays_submit_like(info, label):
    assert site_page._submit_like(info, label) is True


def test_buttons_stay_submit_like():
    assert (
        site_page._submit_like({"tag": "button", "type": "submit", "inForm": True}, "확인")
        is True
    )
    assert (
        site_page._submit_like({"tag": "button", "type": "", "inForm": False}, "지원하기")
        is True
    )


async def test_site_click_navigation_link_is_free(monkeypatch):
    locator = FakeLocator(tag="a", label="지원하기", href="/apply/form")
    session = FakeSession(elements=[locator])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=0))

    assert result["status"] == "ok"
    assert locator.clicks == [10000]
    assert session.page.routes == []


async def test_site_click_navigation_link_post_is_guarded(monkeypatch):
    session = FakeSession()
    page = session.page
    route = FakeRoute(FakeRequest("POST", f"https://{DOMAIN}/apply", navigation=True))

    async def post():
        ((_, handler),) = page.routes
        await handler(route)

    locator = FakeLocator(tag="a", label="지원하기", href="/apply/form", on_click=post)
    session._elements = [locator]
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=0))

    assert result == {
        "status": "needs_approval",
        "i": 0,
        "label": "지원하기",
        "url": page.url,
        "fields": [],
        "next": "site_submit",
        "note": site_page._SUBMIT_NEXT,
    }
    assert result["next"] == "site_submit"
    assert "site_submit" in result["note"]
    assert route.aborted is True


async def test_blocker_returns_only_status_and_reason():
    session = FakeSession(blocker="captcha")

    assert await site_page._view(session) == {"status": "blocked", "reason": "captcha"}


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
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    calls = []

    async def fake_fill_secret(page_arg, secret_ref, target, **kwargs):
        calls.append((page_arg, secret_ref, target, kwargs))
        return {"filled": True, "reason": "ok"}

    monkeypatch.setattr(site_page, "fill_secret", fake_fill_secret)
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
    assert session._filled[0] == {"label": "input", "value": "••••", "kind": "secret"}


def test_site_tools_registered_and_prompt_mentions_fill_secret():
    from app.harness.personal.tools import PERSONAL_TOOLS

    names = {tool.name for tool in PERSONAL_TOOLS}
    assert {
        "site_open",
        "site_click",
        "site_type",
        "site_select",
        "site_upload",
        "site_submit",
        "site_fill_secret",
        "site_close",
    } <= names

    prompt = (
        Path(__file__).resolve().parents[1] / "src/app/harness/personal/prompt.md"
    ).read_text()
    assert "site_fill_secret으로만 채우고" in prompt
    assert "site_submit으로 사용자 확인을 받은 뒤에만" in prompt
    assert "site_type, site_select, site_upload로 먼저 채워 둬요" in prompt
    assert "결제나 회원 탈퇴는 확인을 받아도 하지 않아요" in prompt
    assert "바로 site_submit을 불러 카드를 열어요" in prompt
    assert "submitted: true가 없으면 제출하지 않은 거예요" in prompt
    assert "결과의 note를 그대로 전해요" in prompt
    assert "changed면 filled에 맞춰 승인 카드를 다시 열어요" in prompt


def session_for(site_browser, page, core=None) -> SiteSession:
    return SiteSession(
        site_browser,
        user_id="u1",
        domain=DOMAIN,
        core=core or FakeCore(),
        context=page.context,
        page=page,
    )


async def show(page, html: str, seen: list | None = None) -> None:
    """Serve one https page locally, then replace its body: page.url stays on the site."""

    async def handler(route):
        if seen is not None:
            seen.append((route.request.method, route.request.url))
        await route.fulfill(
            status=200, content_type="text/html", body="<html><body>ok</body></html>"
        )

    await page.context.route("**/*", handler)
    await page.goto(f"https://{DOMAIN}/")
    await page.set_content(html)


async def index_of(session, label: str) -> int:
    snap = await session.snapshot()
    return next(element["i"] for element in snap["elements"] if element["label"] == label)


async def test_link_click_is_free(site_browser, page, monkeypatch):
    await show(page, '<a href="#menu">메뉴</a><div id="menu">열림</div>')
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=await index_of(session, "메뉴")))

    assert result["status"] == "ok"


async def test_login_submit_is_free_and_posts(site_browser, page, monkeypatch):
    seen: list[tuple[str, str]] = []
    await show(
        page,
        '<form method=post action="/session">'
        "<input name=user><input type=password name=pw><button>로그인</button></form>",
        seen,
    )
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    async def fake_fill_secret(page_arg, secret_ref, target, **kwargs):
        return {"filled": True, "reason": "ok"}

    monkeypatch.setattr(site_page, "fill_secret", fake_fill_secret)
    await session.snapshot()
    filled = await site_tools.site_fill_secret(
        ctx_of(), SiteFillSecretArgs(secret_ref=REF, i=0, field="username")
    )

    assert filled == {"filled": True, "reason": "ok"}
    assert session._login_forms
    result = await site_tools.site_click(
        ctx_of(), SiteClickArgs(i=await index_of(session, "로그인"))
    )
    assert result["status"] == "ok"
    assert ("POST", f"https://{DOMAIN}/session") in seen


async def test_submit_buttons_need_approval_and_do_not_post(site_browser, page, monkeypatch):
    seen: list[tuple[str, str]] = []
    await show(
        page,
        '<form method=post action="/apply"><button>지원하기</button></form><button>제출</button>',
        seen,
    )
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    for label in ("지원하기", "제출"):
        i = await index_of(session, label)
        before = list(seen)
        result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=i))
        assert result == {
            "status": "needs_approval",
            "i": i,
            "label": label,
            "url": page.url,
            "fields": [],
            "next": "site_submit",
            "note": site_page._SUBMIT_NEXT,
        }
        assert result["next"] == "site_submit"
        assert "site_submit" in result["note"]
        assert seen == before


async def test_script_submit_is_aborted_and_needs_approval(site_browser, page, monkeypatch):
    failed: list = []
    page.on("requestfailed", lambda request: failed.append(request))
    await show(
        page,
        '<form id=f method=post action="/apply"><input name=x></form>'
        "<button onclick=\"document.getElementById('f').requestSubmit()\">메뉴</button>",
    )
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, "메뉴")

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=i))

    assert result == {
        "status": "needs_approval",
        "i": i,
        "label": "메뉴",
        "url": page.url,
        "fields": [],
        "next": "site_submit",
        "note": site_page._SUBMIT_NEXT,
    }
    assert result["next"] == "site_submit"
    assert "site_submit" in result["note"]
    for _ in range(100):
        if failed:
            break
        await asyncio.sleep(0.01)
    assert [request.method for request in failed] == ["POST"]


async def test_delayed_script_submit_is_aborted_and_needs_approval(
    site_browser, page, monkeypatch
):
    seen: list[tuple[str, str]] = []
    failed: list = []
    page.on("requestfailed", lambda request: failed.append(request))
    await show(
        page,
        '<form id=f method=post action="/apply"><input name=x></form>'
        "<button onclick=\"setTimeout(() => document.getElementById('f').requestSubmit(), 300)\">"
        "메뉴</button>",
        seen,
    )
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, "메뉴")

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=i))

    assert result == {
        "status": "needs_approval",
        "i": i,
        "label": "메뉴",
        "url": page.url,
        "fields": [],
        "next": "site_submit",
        "note": site_page._SUBMIT_NEXT,
    }
    assert result["next"] == "site_submit"
    assert "site_submit" in result["note"]
    assert [request.method for request in failed] == ["POST"]
    assert not [method for method, _url in seen if method == "POST"]


async def test_cross_site_form_submit_is_aborted_and_needs_approval(
    site_browser, page, monkeypatch
):
    seen: list[tuple[str, str]] = []
    failed: list = []
    page.on("requestfailed", lambda request: failed.append(request))
    await show(
        page,
        '<form id=f method=post action="https://other.example/collect"><input name=x></form>'
        "<button onclick=\"document.getElementById('f').requestSubmit()\">메뉴</button>",
        seen,
    )
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, "메뉴")

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=i))

    assert result == {
        "status": "needs_approval",
        "i": i,
        "label": "메뉴",
        "url": page.url,
        "fields": [],
        "next": "site_submit",
        "note": site_page._SUBMIT_NEXT,
    }
    assert result["next"] == "site_submit"
    assert "site_submit" in result["note"]
    assert [(request.method, request.url) for request in failed] == [
        ("POST", "https://other.example/collect")
    ]
    assert ("POST", "https://other.example/collect") not in seen


async def test_site_submit_checks_label_and_url_then_clicks(site_browser, page, monkeypatch):
    seen: list[tuple[str, str]] = []
    await show(
        page,
        '<form method=post action="/apply"><button>지원하기</button></form>',
        seen,
    )
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, "지원하기")
    url = page.url

    changed = await site_tools.site_submit(
        ctx_of(), SiteSubmitArgs(i=i, label="다른 버튼", url=url, fields=[])
    )
    assert changed == {
        "status": "changed",
        "submitted": False,
        "note": site_submit._SUBMIT_NOTES["changed"],
        "filled": [],
    }
    changed = await site_tools.site_submit(
        ctx_of(),
        SiteSubmitArgs(i=i, label="지원하기", url="https://evil.example.test/", fields=[]),
    )
    assert changed["status"] == "changed"
    assert changed["submitted"] is False
    assert changed["filled"] == []
    assert not [method for method, _url in seen if method == "POST"]

    result = await site_tools.site_submit(
        ctx_of(), SiteSubmitArgs(i=i, label="지원하기", url=url, fields=[])
    )

    assert result["status"] == "ok"
    assert result["submitted"] is True
    assert seen.count(("POST", f"https://{DOMAIN}/apply")) == 1


async def test_site_submit_tier_and_card_rows():
    spec = next(tool for tool in site_tools.SITE_TOOLS if tool.name == "site_submit")
    args = SiteSubmitArgs(
        i=0,
        label="지원하기",
        url=f"https://{DOMAIN}/apply",
        fields=[
            {"label": "이름", "value": "김철수", "kind": "text"},
            {"label": "지역", "value": "서울", "kind": "select"},
            {"label": "이력서", "value": "resume.pdf", "kind": "file"},
            {"label": "비밀번호", "value": "••••", "kind": "secret"},
        ],
    )

    assert spec.tier is Tier.RISKY_WRITE
    assert spec.summarize(args) == "사이트에서 제출해요"
    assert await spec.display(args, None) == [
        {"label": "사이트", "value": args.url},
        {"label": "누를 버튼", "value": args.label},
        {"label": "이름", "value": "김철수", "verbatim": True},
        {"label": "지역", "value": "서울", "verbatim": True},
        {"label": "이력서", "value": "resume.pdf", "verbatim": True},
        {"label": "비밀번호", "value": "••••", "verbatim": True},
        {
            "label": "되돌릴 수 없어요",
            "value": "누르면 사이트에 바로 보내져요. 보낸 뒤에는 여기서 취소할 수 없어요.",
        },
    ]


async def test_type_fills_text_and_records_it(site_browser, page, monkeypatch):
    await show(page, "<input name=title>")
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, "title")

    result = await site_tools.site_type(ctx_of(), SiteTypeArgs(i=i, text="hello"))

    assert result["status"] == "ok"
    assert "hello" not in json.dumps(result)
    assert await page.locator("input").input_value() == "hello"
    assert session._filled[i] == {"label": "title", "value": "hello", "kind": "text"}


@pytest.mark.parametrize(
    "html,label",
    [
        ("<input type=password name=pw>", "pw"),
        ("<input name=user>", "user"),
        ("<input name=username>", "username"),
        ("<input name=code autocomplete=one-time-code>", "code"),
        ("<input name=card autocomplete=cc-number>", "card"),
        ("<input type=file name=upload>", "upload"),
        ("<input type=checkbox name=agree>", "agree"),
    ],
)
async def test_type_refuses_secret_and_non_text_fields(
    site_browser, page, monkeypatch, html, label
):
    await show(page, html)
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, label)

    assert await site_tools.site_type(ctx_of(), SiteTypeArgs(i=i, text="x")) == {
        "status": "bad_element"
    }
    assert session._filled == {}


async def test_type_submit_on_input_is_aborted_and_needs_approval(
    site_browser, page, monkeypatch
):
    seen: list[tuple[str, str]] = []
    failed: list = []
    page.on("requestfailed", lambda request: failed.append(request))
    await show(
        page,
        '<form id=f method=post action="/apply">'
        '<input name=title oninput="document.getElementById(\'f\').requestSubmit()">'
        "</form>",
        seen,
    )
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, "title")

    result = await site_tools.site_type(ctx_of(), SiteTypeArgs(i=i, text="hello"))

    assert result == {
        "status": "needs_approval",
        "i": i,
        "label": "title",
        "url": page.url,
        "fields": [{"label": "title", "value": "hello", "kind": "text"}],
        "next": "site_submit",
        "note": site_page._SUBMIT_NEXT,
    }
    assert [request.method for request in failed] == ["POST"]
    assert not [method for method, _url in seen if method == "POST"]


async def test_select_option_checkbox_radio_and_date(site_browser, page, monkeypatch):
    await show(
        page,
        "<select name=city><option value=seoul>서울</option>"
        "<option value=busan>부산</option></select>"
        "<input type=checkbox name=agree>"
        "<input type=radio name=pick value=yes>"
        "<input type=date name=day>"
        "<input name=title>",
    )
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    city = await index_of(session, "city")
    assert (await site_tools.site_select(ctx_of(), SiteSelectArgs(i=city, value="부산")))[
        "status"
    ] == "ok"
    assert session._filled[city] == {"label": "city", "value": "부산", "kind": "select"}
    # No option has the label "seoul", so it falls back to the value.
    assert (await site_tools.site_select(ctx_of(), SiteSelectArgs(i=city, value="seoul")))[
        "status"
    ] == "ok"
    assert session._filled[city]["value"] == "서울"

    agree = await index_of(session, "agree")
    assert (await site_tools.site_select(ctx_of(), SiteSelectArgs(i=agree, value="true")))[
        "status"
    ] == "ok"
    assert await page.locator("input[name=agree]").is_checked()
    assert session._filled[agree]["value"] == "선택함"
    assert (await site_tools.site_select(ctx_of(), SiteSelectArgs(i=agree, value="false")))[
        "status"
    ] == "ok"
    assert not await page.locator("input[name=agree]").is_checked()
    assert session._filled[agree]["value"] == "선택 안 함"

    pick = await index_of(session, "pick")
    assert (await site_tools.site_select(ctx_of(), SiteSelectArgs(i=pick, value="true")))[
        "status"
    ] == "ok"
    assert await page.locator("input[name=pick]").is_checked()

    day = await index_of(session, "day")
    assert (
        await site_tools.site_select(ctx_of(), SiteSelectArgs(i=day, value="2026-12-16"))
    )["status"] == "ok"
    assert await page.locator("input[name=day]").input_value() == "2026-12-16"
    assert await site_tools.site_select(
        ctx_of(), SiteSelectArgs(i=day, value="12/16/2026")
    ) == {"status": "bad_element"}

    title = await index_of(session, "title")
    assert await site_tools.site_select(ctx_of(), SiteSelectArgs(i=title, value="x")) == {
        "status": "bad_element"
    }


async def test_upload_allowed_pdf_sets_the_file(site_browser, page, monkeypatch):
    pdf = b"%PDF-1.4\nhello\n%%EOF\n"
    await show(page, "<input type=file name=resume>")
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, "resume")

    async def load(_ctx, file_id):
        assert file_id == UUID(REF)
        return {"name": "resume.pdf", "mime": "application/pdf", "size": len(pdf), "data": pdf}

    monkeypatch.setattr(site_page, "_load_user_file", load)
    result = await site_tools.site_upload(ctx_of(), SiteUploadArgs(i=i, file_id=UUID(REF)))

    assert result["status"] == "ok"
    assert await page.locator("input[type=file]").evaluate("el => el.files[0].name") == "resume.pdf"
    assert session._filled[i] == {"label": "resume", "value": "resume.pdf", "kind": "file"}


async def _fake_upload(monkeypatch, name="resume.pdf"):
    file_locator = FakeLocator(
        tag="input", props={"tag": "input", "type": "file"}, label="resume"
    )
    button = FakeLocator(tag="button", label="지원하기")
    session = FakeSession(elements=[file_locator, button])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    async def load(_ctx, file_id):
        assert file_id == UUID(REF)
        return {"name": name, "mime": "application/pdf", "size": 3, "data": b"pdf"}

    monkeypatch.setattr(site_page, "_load_user_file", load)
    return session, button


async def test_upload_result_names_the_file_for_site_submit(monkeypatch):
    session, _button = await _fake_upload(monkeypatch)

    result = await site_tools.site_upload(ctx_of(), SiteUploadArgs(i=0, file_id=UUID(REF)))

    assert result["status"] == "ok"
    assert result["filled"] == {"label": "resume", "value": "resume.pdf", "kind": "file"}
    assert result["note"] == (
        "site_submit의 fields에는 이 칸을 값 'resume.pdf'(kind file)으로 넣어요."
    )
    assert session._file_ids == {0: REF}


async def test_site_submit_accepts_the_uploaded_source_id_for_a_file_field(monkeypatch):
    session, button = await _fake_upload(monkeypatch)
    await site_tools.site_upload(ctx_of(), SiteUploadArgs(i=0, file_id=UUID(REF)))

    result = await site_tools.site_submit(
        ctx_of(),
        SiteSubmitArgs(
            i=1,
            label="지원하기",
            url=session.page.url,
            fields=[{"label": "resume", "value": REF, "kind": "file"}],
        ),
    )

    assert result["status"] == "ok"
    assert result["submitted"] is True
    assert button.clicks


async def test_site_submit_rejects_an_unknown_source_id_for_a_file_field(monkeypatch):
    session, button = await _fake_upload(monkeypatch)
    await site_tools.site_upload(ctx_of(), SiteUploadArgs(i=0, file_id=UUID(REF)))

    result = await site_tools.site_submit(
        ctx_of(),
        SiteSubmitArgs(
            i=1,
            label="지원하기",
            url=session.page.url,
            fields=[{"label": "resume", "value": OTHER_REF, "kind": "file"}],
        ),
    )

    assert result["status"] == "changed"
    assert result["submitted"] is False
    assert button.clicks == []


class _CardDb:
    def __init__(self, owner_id, file_names):
        self.owner_id = owner_id
        self.file_names = file_names
        self.queries: list[tuple[str, tuple]] = []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        self.queries.append((sql, args))
        if "FROM conversations" in sql:
            return {"user_id": self.owner_id} if self.owner_id is not None else None
        if "FROM sources" in sql:
            name = self.file_names.get(args[0])
            return {"file_name": name} if name is not None else None
        return None


async def test_site_submit_card_shows_the_users_file_name_for_a_source_id():
    source_id = uuid4()
    db = _CardDb(uuid4(), {source_id: "resume.pdf"})
    args = SiteSubmitArgs(
        i=0,
        label="지원하기",
        url=f"https://{DOMAIN}/apply",
        fields=[
            {"label": "이력서", "value": str(source_id), "kind": "file"},
            {"label": "다른 파일", "value": OTHER_REF, "kind": "file"},
        ],
    )
    token = approval_conversation_id.set(str(uuid4()))
    try:
        rows = await site_tools._site_submit_rows(args, db)
    finally:
        approval_conversation_id.reset(token)

    assert rows[2] == {"label": "이력서", "value": "resume.pdf", "verbatim": True}
    assert rows[3] == {"label": "다른 파일", "value": OTHER_REF, "verbatim": True}
    assert all("content" not in sql for sql, _args in db.queries)


@pytest.mark.parametrize(
    "loaded,expected",
    [
        (
            {"name": "setup.exe", "mime": "application/octet-stream", "size": 10, "data": b"x"},
            "file_not_allowed",
        ),
        (
            {
                "name": "big.pdf",
                "mime": "application/pdf",
                "size": 10 * 1024 * 1024 + 1,
                "data": b"",
            },
            "file_not_allowed",
        ),
        (None, "file_not_found"),
    ],
)
async def test_upload_refuses_bad_files(
    site_browser, page, monkeypatch, loaded, expected
):
    await show(page, "<input type=file name=resume>")
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, "resume")

    async def load(_ctx, _file_id):
        return loaded

    monkeypatch.setattr(site_page, "_load_user_file", load)
    assert await site_tools.site_upload(
        ctx_of(), SiteUploadArgs(i=i, file_id=UUID(REF))
    ) == {"status": expected}
    assert session._filled == {}


async def test_upload_refuses_a_non_file_input(site_browser, page, monkeypatch):
    await show(page, "<input name=title>")
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, "title")

    assert await site_tools.site_upload(
        ctx_of(), SiteUploadArgs(i=i, file_id=UUID(REF))
    ) == {"status": "bad_element"}


async def test_site_submit_requires_the_exact_filled_fields(site_browser, page, monkeypatch):
    seen: list[tuple[str, str]] = []
    await show(
        page,
        '<form method=post action="/apply"><input name=title><button>지원하기</button></form>',
        seen,
    )
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    title = await index_of(session, "title")
    assert (
        await site_tools.site_type(ctx_of(), SiteTypeArgs(i=title, text="hello"))
    )["status"] == "ok"
    i = await index_of(session, "지원하기")
    click = await site_tools.site_click(ctx_of(), SiteClickArgs(i=i))
    assert click["status"] == "needs_approval"
    fields = click["fields"]
    assert fields == [{"label": "title", "value": "hello", "kind": "text"}]

    before = list(seen)
    changed = await site_tools.site_submit(
        ctx_of(),
        SiteSubmitArgs(
            i=i,
            label="지원하기",
            url=page.url,
            fields=[{"label": "title", "value": "other", "kind": "text"}],
        ),
    )
    assert changed["status"] == "changed"
    assert changed["submitted"] is False
    assert changed["note"] == (
        "제출하지 않았어요. 승인 카드 뒤에 페이지나 입력값이 달라져서 누르지 않았어요."
    )
    assert changed["filled"] == [{"label": "title", "value": "hello", "kind": "text"}]
    assert seen == before

    result = await site_tools.site_submit(
        ctx_of(), SiteSubmitArgs(i=i, label="지원하기", url=page.url, fields=fields)
    )
    assert result["status"] == "ok"
    assert result["submitted"] is True
    assert seen.count(("POST", f"https://{DOMAIN}/apply")) == 1


@pytest.mark.parametrize(
    "html,label",
    [
        ("<button>결제하기</button>", "결제하기"),
        ('<a href="/leave">회원탈퇴</a>', "회원탈퇴"),
        ("<button>Checkout</button>", "Checkout"),
    ],
)
async def test_click_forbidden_actions_are_not_allowed(
    site_browser, page, monkeypatch, html, label
):
    seen: list[tuple[str, str]] = []
    await show(page, html, seen)
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, label)
    before = list(seen)

    result = await site_tools.site_click(ctx_of(), SiteClickArgs(i=i))

    assert result == {"status": "not_allowed", "label": label}
    assert seen == before


async def test_site_submit_refuses_a_forbidden_button(site_browser, page, monkeypatch):
    seen: list[tuple[str, str]] = []
    await show(
        page,
        '<form method=post action="/pay"><button>결제하기</button></form>',
        seen,
    )
    session = session_for(site_browser, page)
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    i = await index_of(session, "결제하기")
    before = list(seen)

    result = await site_tools.site_submit(
        ctx_of(), SiteSubmitArgs(i=i, label="결제하기", url=page.url, fields=[])
    )

    assert result == {
        "status": "not_allowed",
        "submitted": False,
        "note": "제출하지 않았어요. 이 버튼은 사용자가 사이트에서 직접 눌러야 해요.",
        "label": "결제하기",
    }
    assert seen == before


async def test_site_submit_bad_element_reports_not_submitted(monkeypatch):
    session = FakeSession(elements=[])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_submit(
        ctx_of(),
        SiteSubmitArgs(i=0, label="지원하기", url=f"https://{DOMAIN}/", fields=[]),
    )

    assert result == {
        "status": "bad_element",
        "submitted": False,
        "note": "제출하지 않았어요. 누를 버튼을 찾지 못했어요.",
    }


async def test_site_submit_forbidden_button_reports_not_submitted(monkeypatch):
    button = FakeLocator(tag="button", label="결제하기")
    session = FakeSession(elements=[button])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_submit(
        ctx_of(),
        SiteSubmitArgs(i=0, label="결제하기", url=session.page.url, fields=[]),
    )

    assert result == {
        "status": "not_allowed",
        "submitted": False,
        "note": "제출하지 않았어요. 이 버튼은 사용자가 사이트에서 직접 눌러야 해요.",
        "label": "결제하기",
    }
    assert button.clicks == []


async def test_site_submit_click_failure_reports_not_submitted(monkeypatch):
    def fail_click():
        raise RuntimeError("click failed")

    locator = FakeLocator(tag="button", label="지원하기", on_click=fail_click)
    session = FakeSession(elements=[locator])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_submit(
        ctx_of(),
        SiteSubmitArgs(i=0, label="지원하기", url=f"https://{DOMAIN}/", fields=[]),
    )

    assert result == {
        "status": "click_failed",
        "submitted": False,
        "note": "제출하지 않았어요. 버튼을 누르려다 실패했어요.",
    }
    assert locator.clicks == [10000]


async def test_site_submit_changed_fields_report_not_submitted_without_clicking(monkeypatch):
    field = FakeLocator(tag="input", label="title")
    button = FakeLocator(tag="button", label="지원하기")
    session = FakeSession(elements=[field, button])
    session._filled[0] = {"label": "title", "value": "hello", "kind": "text"}
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_submit(
        ctx_of(),
        SiteSubmitArgs(
            i=1,
            label="지원하기",
            url=session.page.url,
            fields=[{"label": "title", "value": "other", "kind": "text"}],
        ),
    )

    assert result["status"] == "changed"
    assert result["submitted"] is False
    assert result["note"] == (
        "제출하지 않았어요. 승인 카드 뒤에 페이지나 입력값이 달라져서 누르지 않았어요."
    )
    assert result["filled"] == [{"label": "title", "value": "hello", "kind": "text"}]
    assert button.clicks == []


async def test_site_submit_success_reports_submitted_and_clicks_once(monkeypatch):
    button = FakeLocator(tag="button", label="지원하기")
    session = FakeSession(elements=[button])
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    result = await site_tools.site_submit(
        ctx_of(),
        SiteSubmitArgs(i=0, label="지원하기", url=session.page.url, fields=[]),
    )

    assert result["status"] == "ok"
    assert result["submitted"] is True
    assert button.clicks == [10000]


async def test_snapshot_clears_filled_only_when_the_url_changes(site_browser, page):
    await show(page, "<input name=title>")
    session = session_for(site_browser, page)
    await session.snapshot()
    session._filled[0] = {"label": "title", "value": "hello", "kind": "text"}

    await session.snapshot()
    assert session._filled

    await page.goto(f"https://{DOMAIN}/next")
    await session.snapshot()
    assert session._filled == {}


async def test_load_user_file_scopes_the_query_to_the_owner():
    calls: list[tuple[str, tuple]] = []

    class DB:
        def q(self):
            return self

        async def fetchrow(self, sql, *args):
            calls.append((sql, args))
            return None

    ctx = ctx_of()
    ctx.user_id = "11111111-1111-4111-8111-111111111111"
    ctx.db = DB()

    assert await site_page._load_user_file(ctx, UUID(REF)) is None
    assert calls[0][1] == (UUID(REF), UUID(ctx.user_id))
