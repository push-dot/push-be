import json
from pathlib import Path

import pytest

from app.harness.core_client import CoreError
from app.harness.personal import vault
from app.harness.personal.tools import PERSONAL_TOOLS
from app.harness.policy import TRUSTED_READS, WAITING_TOOLS, Tier
from app.harness.runtime import _gate_answer
from app.harness.tools import ToolContext

RID = "11111111-1111-4111-8111-111111111111"
REF = "22222222-2222-4222-8222-222222222222"
SRC = Path(__file__).resolve().parents[1] / "src" / "app"


class FakeCore:
    def __init__(self, sites=None, fail=None):
        self.calls = []
        self.sites = sites if sites is not None else {"googleConnected": False, "googleEmail": None}
        self.fail = fail

    async def call(self, method, path, **kwargs):
        self.calls.append((method, path, kwargs))
        if self.fail and path.endswith("/requests"):
            raise self.fail
        if path.endswith("/requests"):
            return {"requestId": RID, "expiresAt": "2026-12-16T12:10:00Z"}
        return self.sites


class FakeDb:
    def __init__(self, status="PENDING"):
        self.status = status

    def q(self):
        return self

    async def fetchrow(self, *_args):
        return {"status": self.status}


def ctx_of(core, db=None):
    return ToolContext(
        user_id="u1", company_id=None, conversation_id="c1", job_id="j1",
        tool_call_id="t1", db=db, core=core)


@pytest.fixture
def frames(monkeypatch):
    seen = []
    monkeypatch.setattr(vault, "emit", seen.append)
    return seen


def answers(monkeypatch, **answer):
    monkeypatch.setattr(vault, "interrupt", lambda _payload: answer)


async def test_secure_input_result_has_only_status_and_ref(monkeypatch, frames):
    answers(monkeypatch, option_id="done", secret_ref=REF)
    core = FakeCore()
    args = vault.SecureInputArgs(
        kind="login", label="사람인 로그인", site=vault.SiteArg(domain="Saramin.co.kr", name="사람인"))
    result = await vault.request_secure_input(ctx_of(core), args)
    assert result == {"status": "done", "secretRef": REF}
    pending, done = frames
    assert pending == {
        "type": "request_secure_input", "requestId": RID, "kind": "login", "label": "사람인 로그인",
        "site": {"domain": "saramin.co.kr", "name": "사람인"}, "mode": "persistent",
        "identity": False, "status": "pending", "expiresAt": "2026-12-16T12:10:00Z"}
    assert done == {**pending, "status": "done"}
    method, path, kwargs = core.calls[0]
    assert (method, path) == ("POST", "/api/v1/internal/vault/requests")
    assert kwargs["json"]["kind"] == "SECURE_INPUT"
    assert kwargs["idempotency_key"]


@pytest.mark.parametrize("option,status", [("canceled", "canceled"), (None, "expired")])
async def test_secure_input_not_done(monkeypatch, frames, option, status):
    answers(monkeypatch, option_id=option, secret_ref=REF)
    result = await vault.request_secure_input(
        ctx_of(FakeCore()), vault.SecureInputArgs(kind="otp", label="인증 코드"))
    assert result == {"status": status}
    assert frames[-1]["status"] == status
    assert frames[-1]["mode"] == "ephemeral"


@pytest.mark.parametrize("label", [
    "주민등록번호", "주민 등록 번호", "주민번호 뒷자리", "RRN", "resident registration number",
    "카드번호", "신용카드 번호", "체크카드 비밀번호", "card number", "Credit-Card Number", "CVC",
    "cvv"])
async def test_forbidden_labels_refused_without_core_or_frame(monkeypatch, frames, label):
    answers(monkeypatch, option_id="done", secret_ref=REF)
    core = FakeCore()
    for kind in ("login", "otp", "secret"):
        result = await vault.request_secure_input(
            ctx_of(core), vault.SecureInputArgs(
                kind=kind, label=label, site=vault.SiteArg(domain="saramin.co.kr")))
        assert result == {"status": "refused"}
    assert core.calls == [] and frames == []


@pytest.mark.parametrize("domain", [
    "accounts.google.com", "mail.google.com", "google.com", "ACCOUNTS.GOOGLE.COM.", "accounts.google.co.kr"])
async def test_google_password_never_requested(monkeypatch, frames, domain):
    answers(monkeypatch, option_id="done", secret_ref=REF)
    core = FakeCore()
    site = vault.SiteArg(domain=domain, name="Google")
    assert await vault.request_secure_input(
        ctx_of(core), vault.SecureInputArgs(kind="login", label="로그인", site=site)
    ) == {"status": "refused"}
    assert await vault.request_login_method(ctx_of(core), vault.LoginMethodArgs(site=site)) == {
        "status": "refused"}
    assert await vault.request_secret_use(
        ctx_of(core), vault.SecretUseArgs(secret_ref=REF, site=site, label="x")) == {
        "status": "refused"}
    assert core.calls == [] and frames == []


async def test_not_google_lookalike_is_allowed(monkeypatch, frames):
    answers(monkeypatch, option_id="canceled")
    result = await vault.request_secure_input(
        ctx_of(FakeCore()), vault.SecureInputArgs(
            kind="login", label="로그인", site=vault.SiteArg(domain="notgoogle.com")))
    assert result == {"status": "canceled"}


async def test_core_refusal_becomes_refused(monkeypatch, frames):
    answers(monkeypatch, option_id="done")
    core = FakeCore(fail=CoreError(400, "SECRET_KIND_REFUSED", "no"))
    result = await vault.request_secure_input(
        ctx_of(core), vault.SecureInputArgs(kind="secret", label="증명 번호"))
    assert result == {"status": "refused"} and frames == []


async def test_login_needs_a_site(monkeypatch, frames):
    result = await vault.request_secure_input(
        ctx_of(FakeCore()), vault.SecureInputArgs(kind="login", label="로그인"))
    assert result["status"] == "refused" and frames == []


async def test_identity_label_sets_flag(monkeypatch, frames):
    answers(monkeypatch, option_id="canceled")
    await vault.request_secure_input(
        ctx_of(FakeCore()), vault.SecureInputArgs(kind="secret", label="여권번호"))
    assert frames[0]["identity"] is True


async def test_resumed_run_does_not_show_the_card_again(monkeypatch, frames):
    answers(monkeypatch, option_id="done", secret_ref=REF)
    result = await vault.request_secure_input(
        ctx_of(FakeCore(), FakeDb("APPROVED")),
        vault.SecureInputArgs(kind="secret", label="API 키"))
    assert result["status"] == "done"
    assert [f["status"] for f in frames] == ["done"]


async def test_login_method_with_google(monkeypatch, frames):
    answers(monkeypatch, option_id="google")
    core = FakeCore({"googleConnected": True, "googleEmail": "me@gmail.com"})
    site = vault.SiteArg(domain="saramin.co.kr", name="사람인")
    result = await vault.request_login_method(ctx_of(core), vault.LoginMethodArgs(site=site))
    assert result == {"status": "done", "method": "google"}
    assert frames[0] == {
        "type": "request_login_method", "requestId": RID,
        "site": {"domain": "saramin.co.kr", "name": "사람인"}, "google": {"email": "me@gmail.com"},
        "status": "pending", "expiresAt": "2026-12-16T12:10:00Z"}


async def test_login_method_without_google_account(monkeypatch, frames):
    answers(monkeypatch, option_id="google")
    site = vault.SiteArg(domain="saramin.co.kr")
    result = await vault.request_login_method(ctx_of(FakeCore()), vault.LoginMethodArgs(site=site))
    assert frames[0]["google"] is None
    assert result == {"status": "expired"}


async def test_login_method_survives_unreadable_sites(monkeypatch, frames):
    answers(monkeypatch, option_id="password")

    class Broken(FakeCore):
        async def call(self, method, path, **kwargs):
            if path.endswith("/sites"):
                raise CoreError(403, "FORBIDDEN", "no")
            return await super().call(method, path, **kwargs)

    result = await vault.request_login_method(
        ctx_of(Broken()), vault.LoginMethodArgs(site=vault.SiteArg(domain="saramin.co.kr")))
    assert result == {"status": "done", "method": "password"}
    assert frames[0]["google"] is None


@pytest.mark.parametrize("option,status", [("approved", "approved"), ("denied", "denied"), (None, "expired")])
async def test_secret_use(monkeypatch, frames, option, status):
    answers(monkeypatch, option_id=option)
    args = vault.SecretUseArgs(
        secret_ref=REF, site=vault.SiteArg(domain="saramin.co.kr", name="사람인"), label="로그인")
    result = await vault.request_secret_use(ctx_of(FakeCore()), args)
    assert result == {"status": status}
    assert frames[0]["secretRef"] == REF and frames[-1]["status"] == status


async def test_nothing_stored_or_returned_carries_a_value(monkeypatch, frames):
    """The answer holds a ref only; even a value smuggled into it never reaches a result or frame."""
    value = "hunter2-VALUE"
    answers(monkeypatch, option_id="done", secret_ref=REF, value=value, fields={"password": value})
    core = FakeCore()
    result = await vault.request_secure_input(
        ctx_of(core), vault.SecureInputArgs(
            kind="login", label="로그인", site=vault.SiteArg(domain="saramin.co.kr")))
    blob = json.dumps([result, frames, core.calls], default=str)
    assert value not in blob


def test_tool_args_cannot_carry_a_value():
    for model in (vault.SecureInputArgs, vault.LoginMethodArgs, vault.SecretUseArgs):
        fields = set(model.model_fields)
        assert not fields & {"value", "password", "code", "fields", "secret", "text", "username"}


def test_tools_are_registered_and_wait_alone():
    names = {tool.name for tool in PERSONAL_TOOLS}
    assert WAITING_TOOLS <= names and WAITING_TOOLS <= TRUSTED_READS
    assert all(tool.tier is Tier.READ for tool in PERSONAL_TOOLS if tool.name in WAITING_TOOLS)
    # Only site_fill_secret fills, and it returns the fill result, never the value.
    assert [n for n in names if "fill" in n] == ["site_fill_secret"]
    assert not [n for n in names if "reveal" in n]


def test_only_fill_secret_reaches_the_reveal_route():
    users = [p.name for p in SRC.rglob("*.py") if "/reveal" in p.read_text()]
    assert users == ["fill_secret.py"]


def test_resume_answer_carries_the_ref_only():
    assert _gate_answer({"approvalId": RID, "optionId": "done", "secretRef": REF}) == {
        "option_id": "done", "secret_ref": REF}


def test_frames_pass_the_chat_stream():
    from app.domain.services.conversation import _LIVE_EVENT_TYPES

    assert WAITING_TOOLS <= _LIVE_EVENT_TYPES


def test_prompt_rules():
    text = (SRC / "harness" / "personal" / "prompt.md").read_text()
    assert "request_secure_input" in text and "secret_in_chat" in text
    assert "채팅으로 물어보지 않아요" in text and "주민등록번호" in text
