"""fill_login_code: the emailed code or link goes straight to the page, never to the caller."""

import json
import logging

from app.harness.core_client import CoreError
from app.harness.personal.login_code import fill_login_code

CODE = "123456"
LINK = "https://login.example.test/verify?token=abc"


class Core:
    def __init__(self, answer=None, error=None):
        self.answer = answer or {}
        self.error = error
        self.calls = []

    async def call(self, method, path, **kwargs):
        self.calls.append((method, path, kwargs))
        if self.error:
            raise self.error
        return self.answer


class Target:
    def __init__(self, fail=False):
        self.filled = []
        self.fail = fail

    async def fill(self, value):
        if self.fail:
            raise RuntimeError(f"cannot type {value}")
        self.filled.append(value)


class Page:
    def __init__(self, url):
        self.url = url
        self.gotos = []

    async def goto(self, url):
        self.gotos.append(url)
        self.url = url


async def test_domain_mismatch_refuses_before_the_fetch():
    page = Page("https://evil.test/login")
    core = Core({"code": CODE})
    out = await fill_login_code(
        page,
        Target(),
        site_domain="example.test",
        since="2026-10-21T00:00:00Z",
        core=core,
        user_id="u",
    )
    assert out == {"filled": False, "reason": "domain_mismatch"}
    assert core.calls == []


async def test_http_page_is_refused():
    page = Page("http://login.example.test/login")
    core = Core({"code": CODE})
    out = await fill_login_code(
        page,
        Target(),
        site_domain="example.test",
        since="2026-10-21T00:00:00Z",
        core=core,
        user_id="u",
    )
    assert out == {"filled": False, "reason": "domain_mismatch"}
    assert core.calls == []


async def test_code_is_filled_and_only_the_result_is_returned():
    page = Page("https://login.example.test/login")
    target = Target()
    core = Core({"code": CODE})
    out = await fill_login_code(
        page,
        target,
        site_domain="example.test",
        since="2026-10-21T00:00:00Z",
        core=core,
        user_id="u",
    )
    assert out == {"filled": True, "reason": "ok"}
    assert target.filled == [CODE]
    method, path, kwargs = core.calls[0]
    assert (method, path) == ("POST", "/api/v1/internal/vault/sites/example.test/verification-code")
    assert kwargs["json"] == {"since": "2026-10-21T00:00:00Z"}
    assert CODE not in json.dumps(out)


async def test_link_on_another_host_is_refused():
    page = Page("https://login.example.test/login")
    core = Core({"link": "https://evil.test/verify"})
    out = await fill_login_code(
        page,
        Target(),
        site_domain="example.test",
        since="2026-10-21T00:00:00Z",
        core=core,
        user_id="u",
    )
    assert out == {"filled": False, "reason": "link_mismatch"}
    assert page.gotos == []


async def test_link_on_the_site_host_is_opened():
    page = Page("https://login.example.test/login")
    core = Core({"link": LINK})
    out = await fill_login_code(
        page,
        Target(),
        site_domain="example.test",
        since="2026-10-21T00:00:00Z",
        core=core,
        user_id="u",
    )
    assert out == {"filled": True, "reason": "ok"}
    assert page.gotos == [LINK]


async def test_page_change_during_the_fetch_is_refused():
    page = Page("https://login.example.test/login")

    class Moving(Core):
        async def call(self, method, path, **kwargs):
            out = await super().call(method, path, **kwargs)
            page.url = "https://evil.test/login"
            return out

    target = Target()
    out = await fill_login_code(
        page,
        target,
        site_domain="example.test",
        since="2026-10-21T00:00:00Z",
        core=Moving({"code": CODE}),
        user_id="u",
    )
    assert out == {"filled": False, "reason": "domain_changed"}
    assert target.filled == []


async def test_core_refusal_and_fill_failure_never_leak_the_value(caplog):
    caplog.set_level(logging.DEBUG)
    page = Page("https://login.example.test/login")
    core = Core(error=CoreError(404, "NO_VERIFICATION_MAIL", CODE))
    out = await fill_login_code(
        page,
        Target(),
        site_domain="example.test",
        since="2026-10-21T00:00:00Z",
        core=core,
        user_id="u",
    )
    assert out == {"filled": False, "reason": "code_no_verification_mail"}
    assert CODE not in json.dumps(out) and CODE not in caplog.text

    target = Target(fail=True)
    out = await fill_login_code(
        page,
        target,
        site_domain="example.test",
        since="2026-10-21T00:00:00Z",
        core=Core({"code": CODE}),
        user_id="u",
    )
    assert out == {"filled": False, "reason": "fill_failed"}
    assert CODE not in json.dumps(out) and CODE not in caplog.text
