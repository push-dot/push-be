"""The site tools that act on the open page, with their guards. BROWSER is the one site browser."""

from __future__ import annotations

import contextlib
import mimetypes
import re
from collections.abc import Awaitable, Callable
from typing import Any
from uuid import UUID

from app.browser.action_rules import (
    _CLASSIFY,
    _forbidden,
    _forbidden_path,
    _google_login,
    _label_text,
    _login_submit,
    _submit_like,
)
from app.browser.gateway import BrowserGateway
from app.browser.page_scripts import _CHECKED_LABEL, _TYPE_REFUSED, _UNCHECKED_LABEL
from app.browser.site_browser import SiteBrowser
from app.browser.site_session import SiteSession
from app.browser.site_state import _is_site_host
from app.browser.worker_client import gateway_for
from app.harness.personal.fill_secret import _PROPS, _field_ok, canonical_host, fill_secret
from app.harness.personal.site_args import (
    SiteClickArgs,
    SiteFillSecretArgs,
    SiteOpenArgs,
    SiteSelectArgs,
    SiteTypeArgs,
    SiteUploadArgs,
)
from app.harness.personal.vault import _site, is_google
from app.harness.tools import ToolContext
from app.infrastructure.files import stored_bytes

BROWSER = SiteBrowser()

_MARK_FORM = """el => {
  const f = el.form;
  if (!f) return null;
  if (!f.dataset.pushVault) f.dataset.pushVault = Math.random().toString(36).slice(2);
  return f.dataset.pushVault;
}"""
_GUARDED_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
_UPLOAD_SUFFIXES = (".pdf", ".doc", ".docx", ".hwp", ".png", ".jpg", ".jpeg")
_MAX_UPLOAD_BYTES = 10 * 1024 * 1024
_USERNAME_WORDS = ("user", "login")
_SUBMIT_NEXT = (
    "아직 승인 카드는 없어요. 같은 버튼을 site_submit으로 불러야 사용자에게 승인 카드가 열려요."
)


class _BadElement(Exception):
    """The element cannot take this value."""


def _filled_fields(session: SiteSession) -> list[dict[str, str]]:
    """What the form holds, in element index order, for site_submit's card and its check."""
    return [dict(session._filled[i]) for i in sorted(session._filled)]


def _username_field(props: dict[str, Any]) -> bool:
    """A login name field. _field_ok("username") is broad on purpose for login forms, so here
    only an explicit username/login marker counts; a plain application text field stays typeable."""
    if props.get("tag") != "input" or props.get("type", "") not in ("", "text", "email"):
        return False
    if "username" in str(props.get("autocomplete", "")):
        return True
    names = f"{props.get('name', '')} {props.get('id', '')}".lower()
    return any(word in names for word in _USERNAME_WORDS)


def _secret_field(props: dict[str, Any]) -> bool:
    return _field_ok("password", props) or _field_ok("otp", props) or _username_field(props)


async def _guarded(
    session: SiteSession,
    action: Callable[[], Awaitable[Any]],
    *,
    allow_writes: bool,
) -> bool:
    """Run `action` under the site's write guard unless `allow_writes`.

    Waits for the page to settle, then removes the guard. Returns True when a write was aborted.
    """
    aborted = False
    handler: Callable[[Any], Awaitable[None]] | None = None
    if not allow_writes:

        async def guard_route(route: Any) -> None:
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

        handler = guard_route
        await session.page.route("**/*", handler)
    try:
        await action()
        with contextlib.suppress(Exception):  # a slow page is read as it is
            await session.page.wait_for_load_state("domcontentloaded", timeout=15000)
        if handler is not None:
            # A script may submit after the action: keep the guard up a moment longer.
            with contextlib.suppress(Exception):  # only an extra wait
                await session.page.wait_for_timeout(1000)
    finally:
        if handler is not None:
            with contextlib.suppress(Exception):  # a closed page has no guard
                await session.page.unroute("**/*", handler)
    return aborted


async def _load_user_file(ctx: ToolContext, file_id: UUID) -> dict[str, Any] | None:
    """The user's own uploaded source by id, bytes included, or None when it is not theirs.

    Same ownership rule as read_source_text/SourceStore: the row is selected by id and user_id.
    """
    if ctx.db is None:
        return None
    try:
        owner = UUID(str(ctx.user_id))
    except (TypeError, ValueError, AttributeError):
        return None
    try:
        row = await ctx.db.q().fetchrow(
            "SELECT file_name, mime_type, size, object_key "
            "FROM sources WHERE id = $1 AND user_id = $2",
            file_id,
            owner,
        )
    except Exception:
        return None
    if row is None:
        return None
    try:
        name = str(row["file_name"] or "")
        mime = str(row["mime_type"] or "")
        size = int(row["size"] or 0)
    except (KeyError, IndexError, TypeError, ValueError):
        return None
    try:
        data = await stored_bytes(row)
    except Exception:
        return None
    return {"name": name, "mime": mime, "size": size, "data": data}


async def _view(session: SiteSession) -> dict[str, Any]:
    blocker = await session.blocker()
    if blocker:
        return {"status": "blocked", "reason": blocker}
    return {"status": "ok", **await session.snapshot()}


async def _refuse_page(session: SiteSession) -> dict[str, Any] | None:
    """Every legacy tool passes the same gateway gate as the high-level tools."""
    return await BrowserGateway(BROWSER).guard(session)


async def site_open(ctx: ToolContext, args: SiteOpenArgs) -> dict[str, Any]:
    site = _site(args.site)
    if site is None or is_google(site["domain"]) or _forbidden_path(args.site.domain):
        return {"status": "refused"}
    return await gateway_for(BROWSER).open(ctx, site["domain"])


async def site_click(ctx: ToolContext, args: SiteClickArgs) -> dict[str, Any]:
    session = BROWSER.session_of(ctx.user_id)
    if session is None:
        return {"status": "no_session"}
    refused = await _refuse_page(session)
    if refused is not None:
        return refused
    locator = session.element(args.i)
    if locator is None:
        return {"status": "bad_element"}
    try:
        info = await locator.evaluate(_CLASSIFY)
    except Exception:
        return {"status": "bad_element"}
    if not isinstance(info, dict):
        return {"status": "bad_element"}
    label = _label_text(info.get("label"))
    if _forbidden(str(info.get("label") or "")) or _google_login(label):
        return {"status": "not_allowed", "label": label}
    if _forbidden_path(str(info.get("href") or "")):
        return {"status": "not_allowed", "label": label}
    if info.get("tag") == "input":
        return {"status": "bad_element"}
    submit_like = _submit_like(info, label)
    login_submit = _login_submit(submit_like, info, label, session._login_forms)
    if submit_like and not login_submit:
        return {
            "status": "needs_approval",
            "i": args.i,
            "label": label,
            "url": session.page.url,
            "fields": _filled_fields(session),
            "next": "site_submit",
            "note": _SUBMIT_NEXT,
        }

    # A free click may still submit by script or Enter. Abort any write to this site, then report
    # it so the AI asks through site_submit instead.
    try:
        aborted = await _guarded(
            session,
            lambda: locator.click(timeout=10000),
            allow_writes=login_submit,
        )
    except Exception:
        return {"status": "click_failed"}
    if aborted:
        return {
            "status": "needs_approval",
            "i": args.i,
            "label": label,
            "url": session.page.url,
            "fields": _filled_fields(session),
            "next": "site_submit",
            "note": _SUBMIT_NEXT,
        }
    if not session.on_site():
        return {"status": "left_site"}
    return await _view(session)


async def site_type(ctx: ToolContext, args: SiteTypeArgs) -> dict[str, Any]:
    session = BROWSER.session_of(ctx.user_id)
    if session is None:
        return {"status": "no_session"}
    refused = await _refuse_page(session)
    if refused is not None:
        return refused
    locator = session.element(args.i)
    if locator is None:
        return {"status": "bad_element"}
    try:
        props = await locator.evaluate(_PROPS)
    except Exception:
        return {"status": "bad_element"}
    if not isinstance(props, dict):
        return {"status": "bad_element"}
    tag = props.get("tag")
    kind = str(props.get("type") or "")
    if tag not in ("input", "textarea"):
        return {"status": "bad_element"}
    if tag == "input" and (kind in _TYPE_REFUSED or kind == "password"):
        return {"status": "bad_element"}
    if _secret_field(props):
        return {"status": "bad_element"}
    if str(props.get("autocomplete") or "").startswith("cc-"):
        return {"status": "bad_element"}
    try:
        info = await locator.evaluate(_CLASSIFY)
    except Exception:
        return {"status": "bad_element"}
    label = _label_text(info.get("label") if isinstance(info, dict) else "")
    try:
        aborted = await _guarded(
            session,
            lambda: locator.fill(args.text, timeout=5000),
            allow_writes=False,
        )
    except Exception:
        return {"status": "bad_element"}
    session._filled[args.i] = {"label": label, "value": args.text, "kind": "text"}
    if aborted:
        return {
            "status": "needs_approval",
            "i": args.i,
            "label": label,
            "url": session.page.url,
            "fields": _filled_fields(session),
            "next": "site_submit",
            "note": _SUBMIT_NEXT,
        }
    return await _view(session)


async def _selected_label(locator: Any) -> str:
    try:
        label = await locator.evaluate(
            "el => { const o = el.options[el.selectedIndex]; return o ? o.label : ''; }"
        )
    except Exception:
        return ""
    return str(label or "")


async def site_select(ctx: ToolContext, args: SiteSelectArgs) -> dict[str, Any]:
    session = BROWSER.session_of(ctx.user_id)
    if session is None:
        return {"status": "no_session"}
    refused = await _refuse_page(session)
    if refused is not None:
        return refused
    locator = session.element(args.i)
    if locator is None:
        return {"status": "bad_element"}
    try:
        info = await locator.evaluate(_CLASSIFY)
    except Exception:
        return {"status": "bad_element"}
    if not isinstance(info, dict):
        return {"status": "bad_element"}
    tag = info.get("tag")
    kind = str(info.get("type") or "")
    label = _label_text(info.get("label"))
    chosen = ""

    async def action() -> None:
        nonlocal chosen
        if tag == "select":
            try:
                await locator.select_option(label=args.value, timeout=2000)
                chosen = args.value
            except Exception:
                try:
                    await locator.select_option(value=args.value, timeout=5000)
                except Exception:
                    raise _BadElement from None
                chosen = await _selected_label(locator) or args.value
            return
        if tag == "input" and kind in ("checkbox", "radio"):
            if args.value == "true":
                checked = True
            elif args.value == "false":
                checked = False
            else:
                raise _BadElement
            try:
                if checked:
                    await locator.check(timeout=5000)
                else:
                    await locator.uncheck(timeout=5000)
            except Exception:
                raise _BadElement from None
            chosen = _CHECKED_LABEL if checked else _UNCHECKED_LABEL
            return
        if tag == "input" and kind == "date":
            if re.fullmatch(r"\d{4}-\d{2}-\d{2}", args.value) is None:
                raise _BadElement
            try:
                await locator.fill(args.value, timeout=5000)
            except Exception:
                raise _BadElement from None
            chosen = args.value
            return
        raise _BadElement

    try:
        aborted = await _guarded(session, action, allow_writes=False)
    except _BadElement:
        return {"status": "bad_element"}
    except Exception:
        return {"status": "bad_element"}
    session._filled[args.i] = {"label": label, "value": chosen, "kind": "select"}
    if aborted:
        return {
            "status": "needs_approval",
            "i": args.i,
            "label": label,
            "url": session.page.url,
            "fields": _filled_fields(session),
            "next": "site_submit",
            "note": _SUBMIT_NEXT,
        }
    return await _view(session)


async def site_upload(ctx: ToolContext, args: SiteUploadArgs) -> dict[str, Any]:
    session = BROWSER.session_of(ctx.user_id)
    if session is None:
        return {"status": "no_session"}
    refused = await _refuse_page(session)
    if refused is not None:
        return refused
    locator = session.element(args.i)
    if locator is None:
        return {"status": "bad_element"}
    try:
        props = await locator.evaluate(_PROPS)
    except Exception:
        return {"status": "bad_element"}
    if not isinstance(props, dict) or props.get("tag") != "input" or props.get("type") != "file":
        return {"status": "bad_element"}
    loaded = await _load_user_file(ctx, args.file_id)
    if loaded is None:
        return {"status": "file_not_found"}
    name = str(loaded["name"])
    data = loaded["data"]
    if (
        not name.lower().endswith(_UPLOAD_SUFFIXES)
        or max(int(loaded["size"]), len(data)) > _MAX_UPLOAD_BYTES
    ):
        return {"status": "file_not_allowed"}
    mime = str(loaded["mime"] or "") or (
        mimetypes.guess_type(name)[0] or "application/octet-stream"
    )
    try:
        info = await locator.evaluate(_CLASSIFY)
    except Exception:
        return {"status": "bad_element"}
    label = _label_text(info.get("label") if isinstance(info, dict) else "")
    payload = {"name": name, "mimeType": mime, "buffer": data}
    try:
        aborted = await _guarded(
            session,
            lambda: locator.set_input_files(payload, timeout=5000),
            allow_writes=False,
        )
    except Exception:
        return {"status": "bad_element"}
    session._filled[args.i] = {"label": label, "value": name, "kind": "file"}
    session._file_ids[args.i] = str(args.file_id)
    if aborted:
        return {
            "status": "needs_approval",
            "i": args.i,
            "label": label,
            "url": session.page.url,
            "fields": _filled_fields(session),
            "next": "site_submit",
            "note": _SUBMIT_NEXT,
        }
    return {
        **(await _view(session)),
        "filled": {"label": label, "value": name, "kind": "file"},
        "note": f"site_submit의 fields에는 이 칸을 값 '{name}'(kind file)으로 넣어요.",
    }


async def site_fill_secret(ctx: ToolContext, args: SiteFillSecretArgs) -> dict[str, Any]:
    session = BROWSER.session_of(ctx.user_id)
    if session is None:
        return {"status": "no_session"}
    refused = await _refuse_page(session)
    if refused is not None:
        return refused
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
            info = await locator.evaluate(_CLASSIFY)
        except Exception:
            info = None
        label = _label_text(info.get("label") if isinstance(info, dict) else "")
        session._filled[args.i] = {"label": label, "value": "••••", "kind": "secret"}
        try:
            form_id = await locator.evaluate(_MARK_FORM)
        except Exception:
            form_id = None
        if isinstance(form_id, str) and form_id:
            session._login_forms.add(form_id)
    return result
