"""Secure input tools: the model asks, the person types into a card the app draws, core keeps it.

Each tool opens a request in core (an approvals row), emits its frame, and waits on it like an
approval card. The model gets back a status and, for a saved input, the secretRef: never a value.
Frames and tool args carry labels and sites only. Only fill_secret asks core to reveal a value.
"""
from __future__ import annotations

import re
from collections.abc import Callable
from typing import Any, Literal, cast
from uuid import UUID

from langgraph.types import interrupt
from pydantic import BaseModel, Field

from app.harness.core_client import CoreError, idempotency_key
from app.harness.personal.fill_secret import canonical_host
from app.harness.policy import Tier
from app.harness.status import waiting
from app.harness.tools import ToolContext, ToolSpec, emit

_REQUESTS = "/api/v1/internal/vault/requests"
GATE_KIND = "VAULT_REQUEST"
_CARD_NOT_OPENED = "보안 입력 카드를 열지 못했어요."
_CARD_DONE = "사용자가 보안 입력 카드에 입력을 마쳤어요. 이어서 진행해요."
_IDENTITY_NOT_ACCEPTED = (
    "여권, 운전면허, 외국인등록번호는 받지 않아요. "
    "필요한 곳에 직접 입력해 주세요."
)

# Never asked for, in any form: 주민등록번호 and card numbers. Spaces and hyphens inside a word do
# not hide it ("주민 등록 번호", "card-number").
_REFUSED_LABEL = re.compile(
    r"주민\s*(등록)?\s*(번호|증)|주민번호|social\s*security|\bssn\b|resident\s*registration|\brrn\b|"
    r"(신용|체크|결제|법인)?\s*카드\s*(번호|비밀번호|비번|유효|cvc|cvv)|카드\s*번호|"
    r"(credit|debit|payment|bank)?[\s_-]*card[\s_-]*(number|no\b|num\b|#)|\bcvc\b|\bcvv\b|"
    r"\bcard\s*details\b|cardnumber|"
    r"(구글|google|gmail)\s*(계정)?\s*(비밀번호|비번|password|암호)",
    re.IGNORECASE,
)
# 고유식별정보(여권·운전면허·외국인등록번호): D2에 따라 받지 않아요.
_IDENTITY_LABEL = re.compile(
    r"여권|운전\s*면허|외국인\s*등록|passport|driver'?s?[\s_-]*licen[cs]e|alien[\s_-]*registration",
    re.IGNORECASE,
)
_GOOGLE_HOST = re.compile(r"(^|\.)google\.[a-z.]+$")


class SiteArg(BaseModel):
    domain: str = Field(min_length=1, max_length=253, description="예: saramin.co.kr")
    name: str = Field(default="", max_length=60, description="사용자에게 보이는 이름. 예: 사람인")


class SecureInputArgs(BaseModel):
    kind: Literal["login", "otp", "secret"]
    label: str = Field(min_length=1, max_length=80, description="무엇을 받는지. 예: 사람인 로그인")
    site: SiteArg | None = None
    mode: Literal["persistent", "ephemeral"] = "persistent"


class SecretUseArgs(BaseModel):
    secret_ref: UUID
    site: SiteArg
    label: str = Field(min_length=1, max_length=80)


def asks_forbidden(label: str) -> bool:
    return bool(_REFUSED_LABEL.search(label))


def is_google(domain: str) -> bool:
    host = canonical_host(domain) or ""
    return bool(_GOOGLE_HOST.search(host))


def _site(arg: SiteArg | None) -> dict[str, Any] | None:
    """The site as a frame carries it, or None when it is no host name."""
    host = canonical_host(arg.domain) if arg else None
    return {"domain": host, "name": (cast("SiteArg", arg).name.strip() or host)} if host else None


def _answer(request_id: str) -> dict[str, Any]:
    return interrupt({"approval_id": request_id, "awaiting": "approval", "kind": GATE_KIND}) or {}


async def _open(ctx: ToolContext, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
    """The same call twice (a resumed run replays the tool body) gives the same request."""
    return await ctx.core.call(
        "POST", _REQUESTS, user_id=ctx.user_id, company_id=ctx.company_id,
        json={"conversationId": ctx.conversation_id, "jobId": ctx.job_id, "kind": kind,
              "payload": payload},
        idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id))


async def _still_pending(ctx: ToolContext, request_id: str) -> bool:
    """False when the request was answered already, which is what a resumed run sees."""
    if ctx.db is None:
        return True
    row = await ctx.db.q().fetchrow("SELECT status FROM approvals WHERE id = $1", request_id)
    return row is None or str(row["status"]) == "PENDING"


def _stored_card(frame: dict[str, Any], created: dict[str, Any]) -> dict[str, Any]:
    """Core owns the stored secret's site and label; show those when it returns them."""
    stored = created.get("payload")
    if not isinstance(stored, dict):
        return frame
    return {**frame, **{key: stored[key] for key in ("site", "label") if key in stored}}


async def _ask(
    ctx: ToolContext, tool: str, kind: str, payload: dict[str, Any], frame: dict[str, Any], label: str,
    frame_of: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Open the request, show the card once, wait. Returns the resolved frame and the answer."""
    created = await _open(ctx, kind, payload)
    if frame_of is not None:
        frame = frame_of(frame, created)
    request_id = str(created["requestId"])
    shown = {"type": tool, "requestId": request_id, **frame, "status": "pending",
             "expiresAt": created.get("expiresAt")}
    if await _still_pending(ctx, request_id):
        waiting(request_id, "confirm", label)
        emit(shown)
    return shown, _answer(request_id)


def _resolved(shown: dict[str, Any], status: str) -> dict[str, Any]:
    done = {**shown, "status": status}
    emit(done)
    return done


async def request_secure_input(ctx: ToolContext, args: SecureInputArgs) -> dict[str, Any]:
    if asks_forbidden(args.label):
        return {"status": "refused", "note": _CARD_NOT_OPENED}
    if _IDENTITY_LABEL.search(args.label):
        return {
            "status": "refused", "error": "IDENTITY_NOT_ACCEPTED",
            "note": _IDENTITY_NOT_ACCEPTED}
    site = _site(args.site)
    if args.site is not None and site is None:
        return {"status": "refused", "error": "BAD_SITE", "note": _CARD_NOT_OPENED}
    if site is not None and is_google(site["domain"]):
        return {"status": "refused", "note": _CARD_NOT_OPENED}
    if args.kind == "login" and site is None:
        return {"status": "refused", "error": "SITE_REQUIRED", "note": _CARD_NOT_OPENED}
    # A saved login is named after its site, not the card title the model wrote.
    label = f"{cast("dict[str, Any]", site)['name']} 로그인" if args.kind == "login" else args.label
    mode = "ephemeral" if args.kind == "otp" else args.mode
    payload = {
        "kind": args.kind, "label": label, "site": site, "mode": mode}
    try:
        shown, answer = await _ask(
            ctx, "request_secure_input", "SECURE_INPUT", payload,
            {k: payload[k] for k in ("kind", "label", "site", "mode")}, "보안 입력")
    except CoreError as err:
        if err.code == "SECRET_KIND_REFUSED":
            return {"status": "refused", "note": _CARD_NOT_OPENED}
        raise
    option = answer.get("option_id")
    if option == "done":
        _resolved(shown, "done")
        ref = answer.get("secret_ref")
        return {"status": "done", "note": _CARD_DONE,
                **({"secretRef": ref} if isinstance(ref, str) and ref else {})}
    status = "canceled" if option == "canceled" else "expired"
    _resolved(shown, status)
    return {"status": status}


async def request_secret_use(ctx: ToolContext, args: SecretUseArgs) -> dict[str, Any]:
    site = _site(args.site)
    if site is None or is_google(site["domain"]) or asks_forbidden(args.label):
        return {"status": "refused"}
    payload = {"secretRef": str(args.secret_ref)}
    frame = {"secretRef": str(args.secret_ref), "site": site, "label": args.label}
    shown, answer = await _ask(
        ctx, "request_secret_use", "SECRET_USE", payload, frame, "비밀 사용",
        frame_of=_stored_card)
    option = answer.get("option_id")
    status = "approved" if option == "approved" else "denied" if option == "denied" else "expired"
    _resolved(shown, status)
    return {"status": status}


VAULT_TOOLS = [
    ToolSpec(
        "request_secure_input", Tier.READ, SecureInputArgs, request_secure_input,
        lambda _args: "보안 입력 카드를 열어요"),
    ToolSpec(
        "request_secret_use", Tier.READ, SecretUseArgs, request_secret_use,
        lambda _args: "저장한 비밀을 써도 되는지 물어요"),
]
