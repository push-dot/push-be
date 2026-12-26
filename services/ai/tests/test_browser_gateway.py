"""H-21/J-16/H-23/J-29/J-40: the policy gateway, high-level form tools and Cloudflare client."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest

from app.browser.action_rules import form_hash, normalize_origin, sanitize_form
from app.browser.gateway import BrowserGateway, guard_private_navigation
from app.browser.worker_client import BrowserWorkerClient, RemoteGateway, _flatten
from app.clock import utcnow
from app.domain.access_mode import AccessMode
from app.harness.personal import site_page, site_submit
from app.harness.personal.site_tools import (
    LiveViewArgs,
    SubmitFormArgs,
    ViewPageArgs,
    request_live_view,
    submit_form,
)
from app.harness.policy import Decision, Tier, decide
from app.harness.tools import ToolContext


@pytest.fixture(autouse=True)
def _site_actions_on(monkeypatch):
    monkeypatch.setenv("BOT_SITE_ACTIONS_ENABLED", "true")


DOMAIN = "shop.example.test"
URL = f"https://{DOMAIN}/apply"


@pytest.fixture(autouse=True)
def writes_on(monkeypatch):
    """Development and staging: the Bot may log in and write on outside sites."""
    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.setenv("BOT_SITE_ACTIONS_ENABLED", "true")


class FakePage:
    def __init__(self, url=URL, html="<html><body><p>지원서</p></body></html>", frames=()):
        self.url = url
        self._html = html
        self.frames = list(frames)
        self.waits: list[tuple] = []

    async def content(self):
        return self._html

    async def wait_for_load_state(self, state, **kwargs):
        self.waits.append((state, kwargs.get("timeout")))


class FakeLocator:
    def __init__(self, info, on_click=None):
        self.info = info
        self.on_click = on_click
        self.clicks = 0
        self.filled: list[str] = []

    async def evaluate(self, script, *args):
        if script == site_page._CLASSIFY:
            return self.info
        return self.info

    async def click(self, **kwargs):
        self.clicks += 1
        if self.on_click:
            self.on_click()

    async def fill(self, value, **kwargs):
        self.filled.append(value)


class FakeRequest:
    def __init__(self, url, *, navigation=True):
        self.url = url
        self._navigation = navigation

    def is_navigation_request(self):
        return self._navigation


class FakeRoute:
    def __init__(self, request):
        self.request = request
        self.aborted: str | None = None
        self.continued = False

    async def abort(self, code=None):
        self.aborted = code or "aborted"

    async def continue_(self):
        self.continued = True


class FakeSession:
    def __init__(
        self, *, form=None, elements=(), locators=None, page=None, on_site=True, blocker=None
    ):
        self._form = form or {
            "url": URL,
            "fields": [
                {"label": "이름", "kind": "text", "value": "홍길동"},
                {
                    "label": "비밀번호",
                    "kind": "secret",
                    "value": "••••",
                    "present": True,
                    "length": 7,
                },
            ],
        }
        self._elements = list(elements)
        self._locators = locators or {}
        self.page = page or FakePage()
        self._on_site = on_site
        self._blocker = blocker
        self._snapshot_id = None
        self._snapshot_elements = list(elements)
        self.closed = False
        self.filled: list[tuple[str, str]] = []
        self.domain = DOMAIN
        self._filled = {}
        self._login_forms = set()
        self._file_ids = {}
        self.handover_until: datetime | None = None

    async def snapshot(self):
        return {
            "url": self.page.url,
            "title": "지원서",
            "text": "지원서",
            "elements": self._elements,
        }

    async def form_state(self):
        return self._form

    async def blocker(self):
        return self._blocker

    def on_site(self):
        return self._on_site

    def in_handover(self, now):
        until = self.handover_until
        if until is None:
            return False
        if until.tzinfo is None:
            until = until.replace(tzinfo=UTC)
        if now.tzinfo is None:
            now = now.replace(tzinfo=UTC)
        return now < until

    def end_handover(self):
        self.handover_until = None

    def element(self, i):
        return self._locators.get(i)

    def find_label(self, label):
        for entry in self._snapshot_elements:
            if entry.get("label") == label:
                return int(entry["i"])
        return None

    async def fill_label(self, label, value):
        index = self.find_label(label)
        if index is None:
            return {"ok": False, "reason": "bad_element"}
        entry = self._snapshot_elements[index]
        if entry.get("field") in ("password", "otp"):
            return {"ok": False, "reason": "secret_field"}
        self.filled.append((label, value))
        return {"ok": True, "i": index}

    async def screenshot_for_ai(self):
        return b"\xff\xd8\xffmasked", "지원서"

    async def close(self):
        self.closed = True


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


class FakeQuery:
    def __init__(self, db):
        self.db = db

    async def execute(self, sql, *params):
        self.db.executed.append((sql, params))

    async def fetchval(self, sql, *params):
        self.db.executed.append((sql, params))
        return uuid4()

    async def fetchrow(self, sql, *params):
        self.db.executed.append((sql, params))
        return None if "FROM browser_actions" in sql else self.db.approval


class FakeDB:
    def __init__(self, approval=None):
        self.approval = approval
        self.executed: list[tuple] = []

    def q(self):
        return FakeQuery(self)


class FakeCore:
    def __init__(self):
        self.calls: list[tuple] = []

    async def call(self, method, path, *, user_id, json=None, **kwargs):
        self.calls.append((method, path, user_id, json))
        return {"url": "https://app.example/api/v1/browser/viewer?token=t", "expiresIn": 60}


def ctx_of(db=None, core=None, *, job="job-1", call="call-1"):
    return ToolContext(
        user_id=str(uuid4()),
        company_id=None,
        conversation_id=str(uuid4()),
        job_id=job,
        tool_call_id=call,
        db=db,
        core=core or FakeCore(),
    )


def elements():
    return [
        {"i": 0, "role": "input", "label": "이름", "field": "other"},
        {"i": 1, "role": "input", "label": "비밀번호", "field": "password"},
        {"i": 2, "role": "button", "label": "제출"},
        {"i": 3, "role": "button", "label": "결제하기"},
    ]


def locators():
    return {
        0: FakeLocator({"tag": "input", "type": "text", "label": "이름", "inForm": True}),
        1: FakeLocator({"tag": "input", "type": "password", "label": "비밀번호", "inForm": True}),
        2: FakeLocator({"tag": "button", "type": "submit", "label": "제출", "inForm": True}),
        3: FakeLocator({"tag": "button", "type": "submit", "label": "결제하기", "inForm": True}),
    }


def session_for(**kwargs):
    return FakeSession(elements=elements(), locators=locators(), **kwargs)


def wire(monkeypatch, session):
    """Route the tool-level gateway to this fake session."""
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))
    return session


async def test_snapshot_masks_secrets_and_binds_a_generation():
    session = session_for()
    gateway = BrowserGateway(FakeBrowser(session))
    snap = await gateway.snapshot(session)

    assert snap["snapshot_id"] == session._snapshot_id
    assert snap["form_hash"] == form_hash(sanitize_form(session._form))
    assert snap["form"]["fields"][1] == {
        "label": "비밀번호",
        "kind": "secret",
        "value": "••••",
        "present": True,
        "length": 7,
    }
    assert "hunter2" not in json.dumps(snap)


async def test_fill_form_rejects_secret_labels_and_stale_snapshots(monkeypatch):
    session = wire(monkeypatch, session_for())
    gateway = BrowserGateway(FakeBrowser(session))
    snap = await gateway.snapshot(session)

    stale = await gateway.fill_form(ctx_of(), "stale", {"이름": "김철수"})
    assert stale["status"] == "changed"
    snap = await gateway.snapshot(session)

    secret = await gateway.fill_form(ctx_of(), snap["snapshot_id"], {"비밀번호": "hunter2"})
    assert secret == {"status": "refused", "reason": "SECRET_FIELD", "label": "비밀번호"}
    assert session.filled == []

    ok = await gateway.fill_form(ctx_of(), snap["snapshot_id"], {"이름": "김철수"})
    assert ok["status"] == "ok"
    assert session.filled == [("이름", "김철수")]
    assert ok["snapshot_id"] != snap["snapshot_id"]


@pytest.mark.parametrize("mode", list(AccessMode))
async def test_submit_form_always_asks(mode):
    assert decide(mode, Tier.RISKY_WRITE, "submit_form") is Decision.ASK
    assert decide(mode, Tier.RISKY_WRITE, "site_submit") is Decision.ASK


async def test_submit_form_needs_an_approved_card(monkeypatch):
    session = wire(monkeypatch, session_for())
    gateway = BrowserGateway(FakeBrowser(session))
    snap = await gateway.snapshot(session)
    ctx = ctx_of(FakeDB(approval=None))
    args = SubmitFormArgs(
        snapshot_id=snap["snapshot_id"], label="제출", form_hash=snap["form_hash"]
    )

    result = await submit_form(ctx, args)

    assert result == {"status": "refused", "reason": "APPROVAL_REQUIRED"}
    assert session._locators[2].clicks == 0


async def test_submit_form_stops_when_the_form_changed_after_approval(monkeypatch):
    session = wire(monkeypatch, session_for())
    gateway = BrowserGateway(FakeBrowser(session))
    snap = await gateway.snapshot(session)
    approval = {
        "status": "APPROVED",
        "tool_name": "submit_form",
        "tool_args": {
            "snapshot_id": snap["snapshot_id"],
            "label": "제출",
            "form_hash": snap["form_hash"],
        },
    }
    ctx = ctx_of(FakeDB(approval=approval))
    session._form = {
        "url": URL,
        "fields": [{"label": "이름", "kind": "text", "value": "바뀐값"}],
    }

    result = await submit_form(
        ctx,
        SubmitFormArgs(snapshot_id=snap["snapshot_id"], label="제출", form_hash=snap["form_hash"]),
    )

    assert result["status"] == "changed"
    assert all(locator.clicks == 0 for locator in session._locators.values())


async def test_submit_form_refuses_payment_even_when_approved(monkeypatch):
    session = wire(monkeypatch, session_for())
    gateway = BrowserGateway(FakeBrowser(session))
    snap = await gateway.snapshot(session)
    approval = {
        "status": "APPROVED",
        "tool_name": "submit_form",
        "tool_args": {
            "snapshot_id": snap["snapshot_id"],
            "label": "결제하기",
            "form_hash": snap["form_hash"],
        },
    }
    ctx = ctx_of(FakeDB(approval=approval))

    result = await submit_form(
        ctx,
        SubmitFormArgs(
            snapshot_id=snap["snapshot_id"], label="결제하기", form_hash=snap["form_hash"]
        ),
    )

    assert result == {"status": "refused", "reason": "FORBIDDEN_ACTION"}
    assert all(locator.clicks == 0 for locator in session._locators.values())


async def test_submit_form_clicks_once_and_records_only_labels(monkeypatch):
    session = wire(monkeypatch, session_for())
    gateway = BrowserGateway(FakeBrowser(session))
    snap = await gateway.snapshot(session)
    approval = {
        "status": "APPROVED",
        "tool_name": "submit_form",
        "tool_args": {
            "snapshot_id": snap["snapshot_id"],
            "label": "제출",
            "form_hash": snap["form_hash"],
        },
    }
    db = FakeDB(approval=approval)
    ctx = ctx_of(db)

    result = await submit_form(
        ctx,
        SubmitFormArgs(snapshot_id=snap["snapshot_id"], label="제출", form_hash=snap["form_hash"]),
    )

    assert result["status"] == "submitted"
    assert result["submitted"] is True
    assert session._locators[2].clicks == 1
    inserts = [
        params for sql, params in db.executed if "INSERT INTO browser_actions" in sql
    ]
    assert [params[7] for params in inserts] == ["attempted", "submitted"]
    stored = json.dumps(inserts, default=str)
    assert "홍길동" not in stored and "hunter2" not in stored


async def test_production_keeps_no_site_record_and_the_audit_event_names_the_host_alone(monkeypatch):
    from app.browser.action_record import record_action

    monkeypatch.delenv("BOT_SITE_ACTIONS_ENABLED")
    db = FakeDB()
    await record_action(ctx_of(db), action="close", session=session_for(), outcome="ok")
    assert not [sql for sql, _params in db.executed if "browser_actions" in sql]
    audit = [params for sql, params in db.executed if "record_bot_audit_event" in sql]
    assert len(audit) == 1 and DOMAIN in audit[0]
    assert "/apply" not in json.dumps(audit, default=str)


async def test_view_page_returns_normalized_origins_and_frame_origins():
    page = FakePage(
        html="<html><body><h1>채용</h1><script>x</script></body></html>",
        frames=[
            FakePage(url=f"https://sub.{DOMAIN}/frame"),
            FakePage(url="https://evil.example/x"),
        ],
    )
    session = session_for(page=page)
    gateway = BrowserGateway(FakeBrowser(session))

    result = await gateway.view(session)

    assert result["origin"] == f"https://{DOMAIN}"
    assert result["frames"] == [
        {"url": f"https://sub.{DOMAIN}/frame", "origin": f"https://sub.{DOMAIN}"},
        {"url": "https://evil.example/x", "origin": "https://evil.example"},
    ]
    assert "채용" in result["text"] and "script" not in result["text"]
    assert normalize_origin("https://Shop.Example.test:443/a") == f"https://{DOMAIN}"


async def test_local_browser_does_not_set_a_user_agent():
    from app.browser.site_browser import SiteBrowser

    captured: dict = {}

    class FakeChromium:
        async def new_context(self, **kwargs):
            captured.update(kwargs)
            return object()

    browser = SiteBrowser()
    browser._browser = FakeChromium()
    await browser._new_context({"cookies": [], "origins": []})
    assert "user_agent" not in captured
    assert "userAgent" not in captured


async def test_worker_client_signs_and_flattens(monkeypatch):
    seen: dict = {}

    async def handler(request: httpx.Request) -> httpx.Response:
        seen["headers"] = dict(request.headers)
        seen["body"] = json.loads(request.content)
        return httpx.Response(
            200,
            json={
                "status": "ok",
                "snapshot": {
                    "url": URL,
                    "title": "지원서",
                    "text": "",
                    "elements": [],
                    "form": {"url": URL, "fields": []},
                    "formHash": "ab" * 32,
                },
                "snapshotId": "snap-1",
            },
        )

    client = BrowserWorkerClient(
        "https://browser.example",
        "secret",
        transport=httpx.MockTransport(handler),
        now=lambda: 1_800_000_000,
    )
    result = _flatten(await client.open("user-1", DOMAIN))

    assert seen["headers"]["x-push-browser-user"] == "user-1"
    assert len(seen["headers"]["x-push-browser-sig"]) == 64
    assert seen["body"] == {"domain": DOMAIN}
    assert result["status"] == "ok"
    assert result["snapshot_id"] == "snap-1"
    assert result["form_hash"] == "ab" * 32


async def test_remote_live_view_uses_core_one_time_url():
    core = FakeCore()
    gateway = RemoteGateway(BrowserWorkerClient("https://browser.example", "secret"))
    result = await gateway.live_view(ctx_of(core=core))
    assert result == {
        "status": "live_view",
        "url": "https://app.example/api/v1/browser/viewer?token=t",
        "expires_in": 60,
    }
    assert core.calls[0][1] == "/api/v1/internal/browser/viewer-token"


def test_flatten_submitted():
    assert _flatten({"status": "submitted", "snapshot": {"url": URL}})["submitted"] is True


def test_view_page_args_empty():
    assert ViewPageArgs().model_dump() == {}


async def test_run_tool_records_legacy_site_submit_without_values(monkeypatch):
    from app.harness.personal.site_tools import SITE_TOOLS, SiteSubmitArgs
    from app.harness.tools import run_tool

    session = wire(monkeypatch, session_for())
    session._filled = {0: {"label": "이름", "value": "홍길동", "kind": "text"}}
    db = FakeDB()
    spec = next(tool for tool in SITE_TOOLS if tool.name == "site_submit")
    args = SiteSubmitArgs(
        i=2,
        label="제출",
        url=URL,
        fields=[{"label": "이름", "value": "홍길동", "kind": "text"}],
    )

    result, ok = await run_tool(spec, ctx_of(db), args)

    assert ok is True
    assert result["submitted"] is True
    inserts = [params for sql, params in db.executed if "INSERT INTO browser_actions" in sql]
    assert [(row[3], row[7]) for row in inserts] == [("submit", "attempted"), ("submit", "submitted")]
    assert inserts[1][12] == ["이름"]
    assert "홍길동" not in json.dumps(inserts, default=str)


class RaisingQuery(FakeQuery):
    async def execute(self, sql, *params):
        if "INSERT INTO browser_actions" in sql:
            raise RuntimeError("db down")
        await super().execute(sql, *params)


class RaisingDB(FakeDB):
    def q(self):
        return RaisingQuery(self)


async def test_fill_form_refuses_when_intent_audit_unavailable(monkeypatch):
    session = wire(monkeypatch, session_for())
    gateway = BrowserGateway(FakeBrowser(session))
    snap = await gateway.snapshot(session)

    result = await gateway.fill_form(ctx_of(RaisingDB()), snap["snapshot_id"], {"이름": "김철수"})

    assert result == {"status": "refused", "reason": "AUDIT_UNAVAILABLE"}
    assert session.filled == []


async def test_submit_form_refuses_when_intent_audit_unavailable(monkeypatch):
    session = wire(monkeypatch, session_for())
    gateway = BrowserGateway(FakeBrowser(session))
    snap = await gateway.snapshot(session)

    result = await gateway.submit_form(
        ctx_of(RaisingDB()),
        snapshot_id=snap["snapshot_id"],
        label="제출",
        expected_form_hash=snap["form_hash"],
        approval_id=str(uuid4()),
    )

    assert result == {"status": "refused", "reason": "AUDIT_UNAVAILABLE"}
    assert session._locators[2].clicks == 0


async def test_submit_form_records_attempted_before_click(monkeypatch):
    session = wire(monkeypatch, session_for())
    gateway = BrowserGateway(FakeBrowser(session))
    snap = await gateway.snapshot(session)
    calls: list[str] = []

    class LoggingQuery(FakeQuery):
        async def execute(self, sql, *params):
            if "INSERT INTO browser_actions" in sql:
                calls.append(f"insert:{params[7]}")
            await super().execute(sql, *params)

    class LoggingDB(FakeDB):
        def q(self):
            return LoggingQuery(self)

    session._locators[2].on_click = lambda: calls.append("click")

    result = await gateway.submit_form(
        ctx_of(LoggingDB()),
        snapshot_id=snap["snapshot_id"],
        label="제출",
        expected_form_hash=snap["form_hash"],
        approval_id=str(uuid4()),
    )

    assert result["status"] == "submitted"
    assert calls == ["insert:attempted", "click", "insert:submitted"]
    assert calls.count("click") == 1


async def test_handover_refuses_actions_until_end_or_expiry(monkeypatch):
    session = wire(monkeypatch, session_for())
    gateway = BrowserGateway(FakeBrowser(session))
    snap = await gateway.snapshot(session)
    session.handover_until = utcnow() + timedelta(minutes=5)

    fill = await gateway.fill_form(ctx_of(), snap["snapshot_id"], {"이름": "김철수"})
    submit = await gateway.submit_form(
        ctx_of(),
        snapshot_id=snap["snapshot_id"],
        label="제출",
        expected_form_hash=snap["form_hash"],
        approval_id=str(uuid4()),
    )

    assert fill == {"status": "refused", "reason": "HANDOVER"}
    assert submit == {"status": "refused", "reason": "HANDOVER"}
    assert session.filled == []
    assert all(locator.clicks == 0 for locator in session._locators.values())

    session.end_handover()
    assert session.handover_until is None
    ok = await gateway.fill_form(ctx_of(), snap["snapshot_id"], {"이름": "김철수"})
    assert ok["status"] == "ok"
    assert session.filled == [("이름", "김철수")]

    session.handover_until = utcnow() - timedelta(minutes=1)
    again = await gateway.fill_form(ctx_of(), ok["snapshot_id"], {"이름": "김철수"})
    assert again["status"] == "ok"


async def test_request_live_view_holds_handover_for_ten_minutes_not_token_lifetime(monkeypatch):
    session = session_for()
    monkeypatch.setattr(site_page, "BROWSER", FakeBrowser(session))

    class LiveGateway:
        def __init__(self, result):
            self.result = result

        async def live_view(self, ctx):
            return self.result

    monkeypatch.setattr(
        site_submit,
        "gateway_for",
        lambda browser: LiveGateway(
            {"status": "live_view", "url": "https://viewer.example/t", "expires_in": 60}
        ),
    )
    before = utcnow()
    result = await request_live_view(ctx_of(), LiveViewArgs())

    assert result["status"] == "live_view"
    assert session.handover_until is not None
    assert before + timedelta(minutes=10) <= session.handover_until
    assert session.handover_until <= utcnow() + timedelta(minutes=10)

    monkeypatch.setattr(
        site_submit,
        "gateway_for",
        lambda browser: LiveGateway({"status": "live_view", "url": "https://viewer.example/t"}),
    )
    session.handover_until = None
    await request_live_view(ctx_of(), LiveViewArgs())
    assert session.handover_until is not None
    assert session.handover_until > utcnow() + timedelta(minutes=9)


async def test_private_navigation_route_blocks_non_public_addresses(monkeypatch):
    monkeypatch.setattr(
        "app.browser.gateway._resolve_public", lambda host: ["93.184.216.34"]
    )

    for url in ("http://169.254.169.254/", "https://10.0.0.1/"):
        route = FakeRoute(FakeRequest(url))
        await guard_private_navigation(route)
        assert route.aborted == "blockedbyclient"
        assert route.continued is False

    public = FakeRoute(FakeRequest("https://example.com/"))
    await guard_private_navigation(public)
    assert public.continued is True
    assert public.aborted is None

    subresource = FakeRoute(FakeRequest("http://169.254.169.254/", navigation=False))
    await guard_private_navigation(subresource)
    assert subresource.continued is True
    assert subresource.aborted is None

    def private_resolver(host):
        raise ValueError("host resolves to a private address")

    monkeypatch.setattr("app.browser.gateway._resolve_public", private_resolver)
    resolved_private = FakeRoute(FakeRequest("https://evil.example/"))
    await guard_private_navigation(resolved_private)
    assert resolved_private.aborted == "blockedbyclient"


async def test_field_labels_are_stored_without_the_characters_postgres_refuses():
    from app.browser.action_record import record_action

    db = FakeDB()
    await record_action(ctx_of(db), action="fill", session=session_for(), field_labels=["이\0름", "a\ud83d"])
    stored = [params for sql, params in db.executed if "INSERT INTO browser_actions" in sql]
    assert stored[0][-1] == ["이름", "a\ufffd"]


def test_an_unknown_submit_from_the_worker_reads_as_result_unknown():
    from app.browser.worker_client import _flatten

    assert _flatten({"status": "unknown"})["error"] == "RESULT_UNKNOWN"
