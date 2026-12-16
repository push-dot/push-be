"""Model tools for the per-user site browser.

The model opens one site, sees a snapshot of its elements and moves by index. It never sees an
input value: login fields are filled only by fill_secret, after the user approved the secret use.
A captcha or extra-auth step stops the run, and a page that leaves the site is not used.
"""

from __future__ import annotations

import contextlib
from collections.abc import Awaitable, Callable
from typing import Any, Literal, cast
from uuid import UUID

from pydantic import BaseModel

from app.browser.site_session import BrowserBusy, SiteBrowser, SiteSession
from app.harness.personal.fill_secret import _PROPS, _field_ok, fill_secret
from app.harness.personal.vault import SiteArg, _site, is_google
from app.harness.policy import Tier
from app.harness.tools import ToolContext, ToolSpec

BROWSER = SiteBrowser()

_TAG = "el => el.tagName.toLowerCase()"


class SiteOpenArgs(BaseModel):
    site: SiteArg


class SiteClickArgs(BaseModel):
    i: int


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
        tag = await locator.evaluate(_TAG)
    except Exception:
        return {"status": "bad_element"}
    if tag == "input":
        return {"status": "bad_element"}
    await locator.click(timeout=10000)
    with contextlib.suppress(Exception):
        await session.page.wait_for_load_state("domcontentloaded", timeout=15000)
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
    return await fill_secret(
        session.page,
        str(args.secret_ref),
        locator,
        field=args.field,
        core=ctx.core,
        user_id=ctx.user_id,
        company_id=ctx.company_id,
    )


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
