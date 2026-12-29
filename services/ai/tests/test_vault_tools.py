import json
from pathlib import Path

import pytest

from app.harness.core_client import CoreError
from app.harness.personal import vault
from app.harness.personal.tools import PERSONAL_TOOLS
from app.harness.policy import TRUSTED_READS, WAITING_TOOLS, Tier
from app.harness.runtime_cards import _gate_answer
from app.harness.tools import ToolContext

RID = "11111111-1111-4111-8111-111111111111"
REF = "22222222-2222-4222-8222-222222222222"
SRC = Path(__file__).resolve().parents[1] / "src" / "app"


@pytest.fixture(autouse=True)
def _site_actions_on(monkeypatch):
    monkeypatch.setenv("BOT_SITE_ACTIONS_ENABLED", "true")


class FakeCore:
    def __init__(self, sites=None, fail=None, created=None):
        self.calls = []
        self.sites = sites if sites is not None else {"googleConnected": False, "googleEmail": None}
        self.fail = fail
        self.created = created or {"requestId": RID, "expiresAt": "2026-12-16T12:10:00Z"}

    async def call(self, method, path, **kwargs):
        self.calls.append((method, path, kwargs))
        if self.fail and path.endswith("/requests"):
            raise self.fail
        if path.endswith("/requests"):
            return self.created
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


async def test_secure_input_result_has_only_status_ref_and_note(monkeypatch, frames):
    answers(monkeypatch, option_id="done", secret_ref=REF)
    core = FakeCore()
    args = vault.SecureInputArgs(
        kind="login", label="사람인 로그인", site=vault.SiteArg(domain="Saramin.co.kr", name="사람인"))
    result = await vault.request_secure_input(ctx_of(core), args)
    assert result == {
        "status": "done", "note": "사용자가 보안 입력 카드에 입력을 마쳤어요. 이어서 진행해요.",
        "secretRef": REF}
    pending, done = frames
    assert pending == {
        "type": "request_secure_input", "requestId": RID, "kind": "login", "label": "사람인 로그인",
        "site": {"domain": "saramin.co.kr", "name": "사람인"}, "mode": "persistent",
        "status": "pending", "expiresAt": "2026-12-16T12:10:00Z"}
    assert done == {**pending, "status": "done"}
    method, path, kwargs = core.calls[0]
    assert (method, path) == ("POST", "/api/v1/internal/vault/requests")
    assert kwargs["json"]["kind"] == "SECURE_INPUT"
    assert kwargs["idempotency_key"]


async def test_secure_input_failure_result_carries_note(monkeypatch, frames):
    result = await vault.request_secure_input(
        ctx_of(FakeCore()), vault.SecureInputArgs(kind="login", label="로그인"))
    assert result == {"status": "refused", "error": "SITE_REQUIRED",
                      "note": "보안 입력 카드를 열지 못했어요."}


async def test_secure_input_success_result_carries_note(monkeypatch, frames):
    answers(monkeypatch, option_id="done", secret_ref=REF)
    result = await vault.request_secure_input(
        ctx_of(FakeCore()), vault.SecureInputArgs(kind="otp", label="인증 코드"))
    assert result["note"] == "사용자가 보안 입력 카드에 입력을 마쳤어요. 이어서 진행해요."


async def test_login_card_label_is_site_name_not_model_title(monkeypatch, frames):
    answers(monkeypatch, option_id="canceled")
    core = FakeCore()
    await vault.request_secure_input(
        ctx_of(core), vault.SecureInputArgs(
            kind="login", label="사람인 로그인 저장",
            site=vault.SiteArg(domain="saramin.co.kr", name="사람인")))
    assert core.calls[0][2]["json"]["payload"]["label"] == "사람인 로그인"
    assert frames[0]["label"] == "사람인 로그인"


async def test_login_card_label_falls_back_to_domain(monkeypatch, frames):
    answers(monkeypatch, option_id="canceled")
    core = FakeCore()
    await vault.request_secure_input(
        ctx_of(core), vault.SecureInputArgs(
            kind="login", label="사람인 로그인 저장",
            site=vault.SiteArg(domain="saramin.co.kr", name="")))
    assert core.calls[0][2]["json"]["payload"]["label"] == "saramin.co.kr 로그인"


async def test_otp_card_keeps_model_label(monkeypatch, frames):
    answers(monkeypatch, option_id="canceled")
    core = FakeCore()
    await vault.request_secure_input(
        ctx_of(core), vault.SecureInputArgs(kind="otp", label="인증 코드"))
    assert core.calls[0][2]["json"]["payload"]["label"] == "인증 코드"


@pytest.mark.parametrize("option,status", [("canceled", "canceled"), (None, "expired")])
async def test_secure_input_not_done(monkeypatch, frames, option, status):
    answers(monkeypatch, option_id=option, secret_ref=REF)
    result = await vault.request_secure_input(
        ctx_of(FakeCore()), vault.SecureInputArgs(kind="otp", label="인증 코드"))
    assert result == {"status": status}
    assert frames[-1]["status"] == status
    assert frames[-1]["mode"] == "ephemeral"


async def test_otp_secure_input_sends_ephemeral_payload(monkeypatch, frames):
    answers(monkeypatch, option_id="canceled")
    core = FakeCore()
    result = await vault.request_secure_input(
        ctx_of(core), vault.SecureInputArgs(kind="otp", label="인증 코드", mode="ephemeral"))
    assert result == {"status": "canceled"}
    body = core.calls[0][2]["json"]
    assert body["kind"] == "SECURE_INPUT"
    assert body["payload"]["kind"] == "otp" and body["payload"]["mode"] == "ephemeral"


@pytest.mark.parametrize("label", [
    "주민등록번호", "주민 등록 번호", "주민번호 뒷자리", "RRN", "resident registration number", "Social Security number",
    "카드번호", "신용카드 번호", "체크카드 비밀번호", "card number", "Credit-Card Number", "CVC",
    "cvv"])
async def test_forbidden_labels_refused_without_core_or_frame(monkeypatch, frames, label):
    answers(monkeypatch, option_id="done", secret_ref=REF)
    core = FakeCore()
    for kind in ("login", "otp", "secret"):
        result = await vault.request_secure_input(
            ctx_of(core), vault.SecureInputArgs(
                kind=kind, label=label, site=vault.SiteArg(domain="saramin.co.kr")))
        assert result == {"status": "refused", "note": "보안 입력 카드를 열지 못했어요."}
    assert core.calls == [] and frames == []


@pytest.mark.parametrize("label", ["구글 비밀번호", "Google password", "gmail 계정 비밀번호"])
def test_google_account_password_is_forbidden(label):
    assert vault.asks_forbidden(label)


def test_site_own_password_label_is_not_forbidden():
    assert not vault.asks_forbidden("사람인 비밀번호")


@pytest.mark.parametrize("domain", [
    "accounts.google.com", "mail.google.com", "google.com", "ACCOUNTS.GOOGLE.COM.", "accounts.google.co.kr"])
async def test_google_password_never_requested(monkeypatch, frames, domain):
    answers(monkeypatch, option_id="done", secret_ref=REF)
    core = FakeCore()
    site = vault.SiteArg(domain=domain, name="Google")
    assert await vault.request_secure_input(
        ctx_of(core), vault.SecureInputArgs(kind="login", label="로그인", site=site)
    ) == {"status": "refused", "note": "보안 입력 카드를 열지 못했어요."}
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
    assert result == {"status": "refused", "note": "보안 입력 카드를 열지 못했어요."}
    assert frames == []


async def test_login_needs_a_site(monkeypatch, frames):
    result = await vault.request_secure_input(
        ctx_of(FakeCore()), vault.SecureInputArgs(kind="login", label="로그인"))
    assert result["status"] == "refused" and frames == []


@pytest.mark.parametrize("label", [
    "여권번호", "여권 번호", "운전면허 번호", "운전 면허", "외국인등록번호", "외국인 등록 번호",
    "passport number", "Driver's License", "alien registration"])
async def test_identity_labels_refused_without_core_or_frame(monkeypatch, frames, label):
    answers(monkeypatch, option_id="done", secret_ref=REF)
    core = FakeCore()
    result = await vault.request_secure_input(
        ctx_of(core), vault.SecureInputArgs(kind="secret", label=label))
    assert result == {
        "status": "refused", "error": "IDENTITY_NOT_ACCEPTED",
        "note": "여권, 운전면허, 외국인등록번호는 받지 않아요. 필요한 곳에 직접 입력해 주세요."}
    assert core.calls == [] and frames == []


async def test_resumed_run_does_not_show_the_card_again(monkeypatch, frames):
    answers(monkeypatch, option_id="done", secret_ref=REF)
    result = await vault.request_secure_input(
        ctx_of(FakeCore(), FakeDb("APPROVED")),
        vault.SecureInputArgs(kind="secret", label="API 키"))
    assert result["status"] == "done"
    assert [f["status"] for f in frames] == ["done"]


@pytest.mark.parametrize("option,status", [("approved", "approved"), ("denied", "denied"), (None, "expired")])
async def test_secret_use(monkeypatch, frames, option, status):
    answers(monkeypatch, option_id=option)
    args = vault.SecretUseArgs(
        secret_ref=REF, site=vault.SiteArg(domain="saramin.co.kr", name="사람인"), label="로그인")
    core = FakeCore()
    result = await vault.request_secret_use(ctx_of(core), args)
    assert result == {"status": status}
    assert frames[0]["secretRef"] == REF and frames[-1]["status"] == status
    assert frames[0]["site"] == {"domain": "saramin.co.kr", "name": "사람인"}
    assert frames[0]["label"] == "로그인"
    assert core.calls[0][2]["json"]["payload"] == {"secretRef": REF}


async def test_secret_use_frame_shows_core_stored_site_and_label(monkeypatch, frames):
    answers(monkeypatch, option_id="approved")
    core = FakeCore(created={
        "requestId": RID, "expiresAt": "2026-12-16T12:10:00Z",
        "payload": {"secretRef": REF, "label": "원티드 로그인",
                    "site": {"domain": "wanted.co.kr", "name": "원티드"}}})
    args = vault.SecretUseArgs(
        secret_ref=REF, site=vault.SiteArg(domain="saramin.co.kr", name="사람인"), label="로그인")
    await vault.request_secret_use(ctx_of(core), args)
    assert frames[0]["secretRef"] == REF
    assert frames[0]["site"] == {"domain": "wanted.co.kr", "name": "원티드"}
    assert frames[0]["label"] == "원티드 로그인"


@pytest.mark.parametrize("site,label", [
    (vault.SiteArg(domain=" "), "로그인"),
    (vault.SiteArg(domain="saramin.co.kr"), "카드번호"),
])
async def test_secret_use_refused_before_core(monkeypatch, frames, site, label):
    answers(monkeypatch, option_id="approved")
    core = FakeCore()
    result = await vault.request_secret_use(
        ctx_of(core), vault.SecretUseArgs(secret_ref=REF, site=site, label=label))
    assert result == {"status": "refused"}
    assert core.calls == [] and frames == []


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
    for model in (vault.SecureInputArgs, vault.SecretUseArgs):
        fields = set(model.model_fields)
        assert not fields & {"value", "password", "code", "fields", "secret", "text", "username"}


def test_tools_are_registered_and_wait_alone():
    names = {tool.name for tool in PERSONAL_TOOLS}
    assert names >= WAITING_TOOLS and WAITING_TOOLS <= TRUSTED_READS
    assert all(tool.tier is Tier.READ for tool in PERSONAL_TOOLS if tool.name in WAITING_TOOLS)
    # Only site_fill_secret fills a secret, and it returns the fill result, never the value.
    assert [n for n in names if n.startswith("site_fill")] == ["site_fill_secret"]
    assert not [n for n in names if "reveal" in n]


def test_removed_login_method_and_code_tools():
    names = {tool.name for tool in PERSONAL_TOOLS}
    assert "request_" + "login_method" not in names
    assert "fill_" + "login_code" not in names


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
    assert "request_secure_input(kind=otp, mode=ephemeral)" in text
    assert "메일이나 문자를 검색하거나 읽지 않아요" in text


def test_prompt_does_not_repeat_mask_notice_or_reopen_card():
    text = (SRC / "harness" / "personal" / "prompt.md").read_text()
    assert "카드를 다시 열지도 묻지 않아요" in text
    assert "보안 입력 카드로 다시 받을지 물어요" not in text
    assert "저장한 로그인 정보는 그대로 있어요." in text


def test_prompt_reads_job_sites_without_login_first():
    text = (SRC / "harness" / "personal" / "prompt.md").read_text()
    assert "채용 사이트는 먼저 로그인 없이 읽어요" in text
    assert "미리 저장하자고 먼저 말하지 않아요" in text
    assert "사이트에 로그인해야 하면" not in text


async def test_secret_use_result_never_carries_a_value(monkeypatch, frames):
    value = "hunter2-SECRET-VALUE"
    answers(monkeypatch, option_id="approved", fields={"password": value})
    core = FakeCore(created={
        "requestId": RID, "expiresAt": "2026-12-16T12:10:00Z",
        "fields": {"password": value}})
    result = await vault.request_secret_use(
        ctx_of(core),
        vault.SecretUseArgs(
            secret_ref=REF,
            site=vault.SiteArg(domain="saramin.co.kr", name="사람인"),
            label="로그인",
        ))
    assert result == {"status": "approved"}
    assert value not in json.dumps([result, frames], default=str)


async def test_fill_secret_returns_only_a_fill_status_and_never_the_value():
    from app.harness.personal.fill_secret import fill_secret

    value = "hunter2-FILLED-VALUE"

    class Handle:
        def __init__(self, frame):
            self.frame = frame

        async def owner_frame(self):
            return self.frame

        async def evaluate(self, _script):
            return {
                "tag": "input", "type": "password", "autocomplete": "", "inputmode": "",
                "maxlength": None, "name": "pw", "id": "pw",
                "disabled": False, "readonly": False,
            }

    class Locator:
        def __init__(self, handle):
            self.handle = handle
            self.filled = None

        async def element_handle(self, **_kwargs):
            return self.handle

        async def fill(self, value, **_kwargs):
            self.filled = value

    class Frame:
        url = "https://saramin.co.kr/login"
        parent_frame = None

    class Page:
        url = "https://saramin.co.kr/login"

    class Core:
        def __init__(self):
            self.calls = []

        async def call(self, method, path, **kwargs):
            self.calls.append((method, path, kwargs))
            if path.endswith("/status"):
                return {"exists": True, "kind": "login", "domain": "saramin.co.kr"}
            return {"fields": {"username": "user", "password": value}}

    locator = Locator(Handle(Frame()))
    core = Core()
    result = await fill_secret(Page(), REF, locator, field="password", core=core, user_id="u1")
    assert result == {"filled": True, "reason": "ok"}
    assert locator.filled == value, "the browser field received it"
    assert value not in json.dumps(result)
    assert value not in json.dumps(core.calls)
