"""Model tools for the per-user site browser.

The model opens one site, sees a snapshot of its elements and moves by index. It never sees an
input value: login fields are filled only by fill_secret, after the user approved the secret use.
A captcha or extra-auth step stops the run, and a page that leaves the site is not used.
"""

from __future__ import annotations

import contextlib
import re
from collections.abc import Awaitable, Callable
from typing import Any, Literal, cast
from uuid import UUID

from pydantic import BaseModel

from app.browser.site_session import (
    _MAX_LABEL,
    BrowserBusy,
    SiteBrowser,
    SiteSession,
    _is_site_host,
)
from app.harness.personal.fill_secret import _PROPS, _field_ok, canonical_host, fill_secret
from app.harness.personal.vault import SiteArg, _site, is_google
from app.harness.policy import Tier
from app.harness.tools import ToolContext, ToolSpec

BROWSER = SiteBrowser()

_MARK_FORM = """el => {
  const f = el.form;
  if (!f) return null;
  if (!f.dataset.pushVault) f.dataset.pushVault = Math.random().toString(36).slice(2);
  return f.dataset.pushVault;
}"""
_CLASSIFY = """el => {
  const pick = value => typeof value === 'string' && value.trim() ? value : '';
  const label = pick(el.getAttribute('aria-label')) || pick(el.innerText)
    || pick(el.getAttribute('placeholder')) || pick(el.getAttribute('name'));
  const form = el.form || (el.closest ? el.closest('form') : null);
  return {
    tag: el.tagName.toLowerCase(),
    type: (el.getAttribute('type') || '').toLowerCase(),
    label: label,
    formId: form && form.dataset.pushVault ? form.dataset.pushVault : '',
    inForm: !!form,
  };
}"""
_SUBMIT_WORDS = (
    "지원", "제출", "신청", "결제", "구매", "주문", "탈퇴", "삭제", "저장",
    "보내기", "전송", "등록", "확인 및 동의",
    "submit", "apply", "send", "pay", "buy", "order", "delete", "remove",
    "save", "confirm",
)
_LOGIN_WORDS = ("로그인", "login", "sign in")
_GUARDED_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


def _label_text(raw: object) -> str:
    """The label as the snapshot shows it, so the AI can pass it back to site_submit."""
    return re.sub(r"\s+", " ", str(raw or "")).strip()[:_MAX_LABEL]


def _submit_like(info: dict[str, Any], label: str) -> bool:
    tag = info.get("tag")
    kind = info.get("type") or ""
    if tag == "button" and kind in ("", "submit") and info.get("inForm"):
        return True
    if tag == "input" and kind in ("submit", "image"):
        return True
    low = label.lower()
    return any(word in low for word in _SUBMIT_WORDS)


def _login_submit(
    submit_like: bool, info: dict[str, Any], label: str, login_forms: set[str]
) -> bool:
    """The login button of a form the vault just filled. Everything else is a real submit."""
    if not (submit_like and info.get("inForm") and info.get("formId") in login_forms):
        return False
    low = label.lower()
    for word in _LOGIN_WORDS:
        low = low.replace(word, "")
    return not any(word in low for word in _SUBMIT_WORDS)


class SiteOpenArgs(BaseModel):
    site: SiteArg


class SiteClickArgs(BaseModel):
    i: int


class SiteSubmitArgs(BaseModel):
    i: int
    label: str
    url: str


class SiteFillSecretArgs(BaseModel):
    secret_ref: UUID
    i: int
    field: Literal["password", "username", "otp"]


class SiteCloseArgs(BaseModel):
    pass


async def _view(session: SiteSession) -> dict[str, Any]:
    blocker = await session.blocker()
    if blocker:
        return {"status": "blocked", "reason": blocker}
    return {"status": "ok", **await session.snapshot()}


async def site_open(ctx: ToolContext, args: SiteOpenArgs) -> dict[str, Any]:
    site = _site(args.site)
    if site is None or is_google(site["domain"]):
        return {"status": "refused"}
    existing = BROWSER.session_of(ctx.user_id)
    if existing is not None:
        await existing.close()
    try:
        session = await BROWSER.open(ctx.user_id, site["domain"], ctx.core)
    except BrowserBusy:
        return {"status": "busy"}
    return await _view(session)


async def site_click(ctx: ToolContext, args: SiteClickArgs) -> dict[str, Any]:
    session = BROWSER.session_of(ctx.user_id)
    if session is None:
        return {"status": "no_session"}
    locator = session.element(args.i)
    if locator is None:
        return {"status": "bad_element"}
    try:
        info = await locator.evaluate(_CLASSIFY)
    except Exception:
        return {"status": "bad_element"}
    if not isinstance(info, dict):
        return {"status": "bad_element"}
    if info.get("tag") == "input":
        return {"status": "bad_element"}
    label = _label_text(info.get("label"))
    submit_like = _submit_like(info, label)
    login_submit = _login_submit(submit_like, info, label, session._login_forms)
    if submit_like and not login_submit:
        return {"status": "needs_approval", "i": args.i, "label": label, "url": session.page.url}

    # A free click may still submit by script or Enter. Abort any write to this site, then report
    # it so the AI asks through site_submit instead.
    aborted = False
    guard = None
    if not login_submit:

        async def guard(route: Any) -> None:
            nonlocal aborted
            request = route.request
            host = canonical_host(request.url)
            site_write = (
                request.method.upper() not in _GUARDED_METHODS
                and host is not None
                and _is_site_host(host, session.domain)
            )
            # A form can post to another domain, so a write that navigates is aborted anywhere.
            cross_site_submit = request.is_navigation_request() and (
                request.method.upper() not in _GUARDED_METHODS
            )
            if site_write or cross_site_submit:
                aborted = True
                await route.abort()
                return
            await route.continue_()

        await session.page.route("**/*", guard)
    try:
        try:
            await locator.click(timeout=10000)
        except Exception:
            return {"status": "click_failed"}
        with contextlib.suppress(Exception):
            await session.page.wait_for_load_state("domcontentloaded", timeout=15000)
        if guard is not None:
            # A script may submit after the click: keep the guard up a moment longer.
            with contextlib.suppress(Exception):
                await session.page.wait_for_timeout(1000)
    finally:
        if guard is not None:
            with contextlib.suppress(Exception):
                await session.page.unroute("**/*", guard)
    if aborted:
        return {"status": "needs_approval", "i": args.i, "label": label, "url": session.page.url}
    if not session.on_site():
        return {"status": "left_site"}
    return await _view(session)


async def site_fill_secret(ctx: ToolContext, args: SiteFillSecretArgs) -> dict[str, Any]:
    session = BROWSER.session_of(ctx.user_id)
    if session is None:
        return {"status": "no_session"}
    locator = session.element(args.i)
    if locator is None:
        return {"status": "bad_element"}
    try:
        props = await locator.evaluate(_PROPS)
    except Exception:
        return {"status": "bad_element"}
    if not _field_ok(args.field, props):
        return {"status": "bad_element"}
    result = await fill_secret(
        session.page,
        str(args.secret_ref),
        locator,
        field=args.field,
        core=ctx.core,
        user_id=ctx.user_id,
        company_id=ctx.company_id,
    )
    if result.get("filled"):
        try:
            form_id = await locator.evaluate(_MARK_FORM)
        except Exception:
            form_id = None
        if isinstance(form_id, str) and form_id:
            session._login_forms.add(form_id)
    return result


async def _site_submit_rows(args: SiteSubmitArgs, _db: Any) -> list[dict[str, str]]:
    """The approval card: which page, and which button the AI will press."""
    return [
        {"label": "사이트", "value": args.url},
        {"label": "누를 버튼", "value": args.label},
    ]


async def site_submit(ctx: ToolContext, args: SiteSubmitArgs) -> dict[str, Any]:
    """Click a submit-like element after the user approved this exact page and label."""
    session = BROWSER.session_of(ctx.user_id)
    if session is None:
        return {"status": "no_session"}
    locator = session.element(args.i)
    if locator is None:
        return {"status": "bad_element"}
    try:
        info = await locator.evaluate(_CLASSIFY)
    except Exception:
        return {"status": "bad_element"}
    if not isinstance(info, dict):
        return {"status": "bad_element"}
    if _label_text(info.get("label")) != args.label or session.page.url != args.url:
        return {"status": "changed"}
    try:
        await locator.click(timeout=10000)
    except Exception:
        return {"status": "click_failed"}
    with contextlib.suppress(Exception):
        await session.page.wait_for_load_state("domcontentloaded", timeout=15000)
    if not session.on_site():
        return {"status": "left_site"}
    return await _view(session)


async def site_close(ctx: ToolContext, _args: SiteCloseArgs) -> dict[str, Any]:
    session = BROWSER.session_of(ctx.user_id)
    if session is None:
        return {"status": "no_session"}
    await session.close()
    return {"status": "closed"}


ToolRun = Callable[[ToolContext, BaseModel], Awaitable[dict[Any, Any]]]

SITE_TOOLS = [
    ToolSpec(
        "site_open",
        Tier.SAFE_WRITE,
        SiteOpenArgs,
        cast(ToolRun, site_open),
        lambda _args: "사이트를 열어요",
    ),
    ToolSpec(
        "site_click",
        Tier.SAFE_WRITE,
        SiteClickArgs,
        cast(ToolRun, site_click),
        lambda _args: "사이트에서 눌러요",
    ),
    ToolSpec(
        "site_submit",
        Tier.RISKY_WRITE,
        SiteSubmitArgs,
        cast(ToolRun, site_submit),
        lambda _args: "사이트에서 제출해요",
        display=_site_submit_rows,
    ),
    ToolSpec(
        "site_fill_secret",
        Tier.SAFE_WRITE,
        SiteFillSecretArgs,
        cast(ToolRun, site_fill_secret),
        lambda _args: "저장한 정보를 넣어요",
    ),
    ToolSpec(
        "site_close",
        Tier.SAFE_WRITE,
        SiteCloseArgs,
        cast(ToolRun, site_close),
        lambda _args: "사이트를 닫아요",
    ),
]
