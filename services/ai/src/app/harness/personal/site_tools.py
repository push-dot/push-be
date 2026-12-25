"""Model tools for the per-user site browser.

The model opens one site, sees a snapshot of its elements and moves by index. It never sees an
input value: login fields are filled only by fill_secret, after the user approved the secret use.
A captcha or extra-auth step stops the run, and a page that leaves the site is not used.
"""

from __future__ import annotations

import contextlib
import json
import logging
import mimetypes
import re
from collections.abc import Awaitable, Callable
from datetime import timedelta
from typing import Any, Literal, cast
from uuid import UUID, uuid4

from pydantic import BaseModel, Field

from app.browser.gateway import (
    _CLASSIFY,
    BrowserGateway,
    _forbidden,
    _forbidden_path,
    _google_login,
    _label_text,
    _login_submit,
    _submit_like,
    sanitize_form,
)
from app.browser.site_session import (
    _CHECKED_LABEL,
    _TYPE_REFUSED,
    _UNCHECKED_LABEL,
    SiteBrowser,
    SiteSession,
    _is_site_host,
)
from app.browser.worker_client import gateway_for
from app.clock import utcnow
from app.domain import entities as ent
from app.harness.approval import approval_conversation_id, approval_id_for
from app.harness.personal.fill_secret import _PROPS, _field_ok, canonical_host, fill_secret
from app.harness.personal.vault import SiteArg, _site, is_google
from app.harness.policy import Tier
from app.harness.tools import ToolContext, ToolSpec
from app.infrastructure.files import stored_bytes
from app.infrastructure.store_operations import OperationStore

BROWSER = SiteBrowser()

HANDOVER_MINUTES = 10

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
_SUBMIT_NOTES = {
    "no_session": "제출하지 않았어요. 열린 사이트가 없어요.",
    "bad_element": "제출하지 않았어요. 누를 버튼을 찾지 못했어요.",
    "not_allowed": "제출하지 않았어요. 이 버튼은 사용자가 사이트에서 직접 눌러야 해요.",
    "changed": "제출하지 않았어요. 승인 카드 뒤에 페이지나 입력값이 달라져서 누르지 않았어요.",
    "left_site": "제출하지 않았어요. 사이트를 벗어나 있어서 누르지 않았어요.",
    "blocked": "제출하지 않았어요. 보안문자나 추가 인증이 나와서 누르지 않았어요.",
    "click_failed": "제출하지 않았어요. 버튼을 누르려다 실패했어요.",
}
_NOT_SUBMITTED = "제출하지 않았어요."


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


class SiteOpenArgs(BaseModel):
    site: SiteArg


class SiteClickArgs(BaseModel):
    i: int


class SiteTypeArgs(BaseModel):
    i: int
    text: str = Field(max_length=2000)


class SiteSelectArgs(BaseModel):
    i: int
    value: str


class SiteUploadArgs(BaseModel):
    i: int
    file_id: UUID


class SiteSubmitField(BaseModel):
    label: str
    value: str = Field(description="file이면 site_upload 결과의 파일 이름")
    kind: Literal["text", "select", "file", "secret"]


class SiteSubmitArgs(BaseModel):
    i: int
    label: str
    url: str
    fields: list[SiteSubmitField]


class SiteFillSecretArgs(BaseModel):
    secret_ref: UUID
    i: int
    field: Literal["password", "username", "otp"]


class SiteCloseArgs(BaseModel):
    pass


class FillFormArgs(BaseModel):
    snapshot_id: str = Field(min_length=8, max_length=80)
    fields: dict[str, str]


class SubmitFormArgs(BaseModel):
    snapshot_id: str = Field(min_length=8, max_length=80)
    label: str = Field(min_length=1, max_length=80)
    form_hash: str = Field(pattern=r"^[0-9a-f]{64}$")


class ViewPageArgs(BaseModel):
    pass


class LiveViewArgs(BaseModel):
    pass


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


_CARD_OWNER = "SELECT user_id FROM conversations WHERE id = $1"
_CARD_FILE_NAME = "SELECT file_name FROM sources WHERE id = $1 AND user_id = $2"


def _uuid_value(value: str) -> bool:
    """A canonical UUID only, so a file name that merely resembles one stays as it is."""
    try:
        return str(UUID(value)) == value.lower()
    except (AttributeError, TypeError, ValueError):
        return False


async def _card_file_name(db: Any, value: str) -> str | None:
    """The card user's own file name for a source id; reads the name, never the bytes."""
    conversation_id = approval_conversation_id.get()
    if db is None or not conversation_id:
        return None
    try:
        owner = await db.q().fetchrow(_CARD_OWNER, UUID(str(conversation_id)))
        if owner is None:
            return None
        row = await db.q().fetchrow(_CARD_FILE_NAME, UUID(value), owner["user_id"])
    except Exception:
        return None
    if row is None:
        return None
    try:
        name = str(row["file_name"] or "")
    except (KeyError, IndexError, TypeError):
        return None
    return name or None


async def _site_submit_rows(args: SiteSubmitArgs, _db: Any) -> list[dict[str, str]]:
    """The approval card: which page, which button, and everything the form will send."""
    rows = [
        {"label": "사이트", "value": args.url},
        {"label": "누를 버튼", "value": args.label},
    ]
    for field in args.fields:
        value = field.value
        if field.kind == "file" and _uuid_value(value):
            value = await _card_file_name(_db, value) or value
        rows.append({"label": field.label, "value": value, "verbatim": True})
    rows.append(
        {
            "label": "되돌릴 수 없어요",
            "value": "누르면 사이트에 바로 보내져요. 보낸 뒤에는 여기서 취소할 수 없어요.",
        }
    )
    return rows


def _submitted_fields(session: SiteSession, args: SiteSubmitArgs) -> list[dict[str, str]]:
    """The submitted fields, with an uploaded file's source id read as its file name."""
    fields = []
    for field in args.fields:
        value = field.value
        if field.kind == "file" and value in session._file_ids.values():
            index = next(i for i, file_id in session._file_ids.items() if file_id == value)
            filled = session._filled.get(index)
            if filled is not None:
                value = filled["value"]
        fields.append({"label": field.label, "value": value, "kind": field.kind})
    return fields


def _not_submitted(status: str, **extra: Any) -> dict[str, Any]:
    """A site_submit result that did not click, with a note the model can quote."""
    return {"status": status, "submitted": False, "note": _SUBMIT_NOTES[status], **extra}


async def site_submit(ctx: ToolContext, args: SiteSubmitArgs) -> dict[str, Any]:
    """Click a submit-like element after the user approved this exact page, label and fields."""
    session = BROWSER.session_of(ctx.user_id)
    if session is None:
        return _not_submitted("no_session")
    refused = await _refuse_page(session)
    if refused is not None:
        status = str(refused.get("status") or "")
        return {
            **refused,
            "submitted": False,
            "note": _SUBMIT_NOTES.get(status, _NOT_SUBMITTED),
        }
    locator = session.element(args.i)
    if locator is None:
        return _not_submitted("bad_element")
    try:
        info = await locator.evaluate(_CLASSIFY)
    except Exception:
        return _not_submitted("bad_element")
    if not isinstance(info, dict):
        return _not_submitted("bad_element")
    label = _label_text(info.get("label"))
    if _forbidden(str(info.get("label") or "")):
        return _not_submitted("not_allowed", label=label)
    if label != args.label or session.page.url != args.url:
        return _not_submitted("changed", filled=_filled_fields(session))
    if _submitted_fields(session, args) != _filled_fields(session):
        return _not_submitted("changed", filled=_filled_fields(session))
    try:
        await locator.click(timeout=10000)
    except Exception:
        return _not_submitted("click_failed")
    with contextlib.suppress(Exception):  # a slow page is read as it is
        await session.page.wait_for_load_state("domcontentloaded", timeout=15000)
    if not session.on_site():
        return {"status": "left_site", "submitted": True}
    return {**await _view(session), "submitted": True}


async def site_close(ctx: ToolContext, _args: SiteCloseArgs) -> dict[str, Any]:
    return await gateway_for(BROWSER).close(ctx)


async def _card_session(db: Any) -> SiteSession | None:
    conversation_id = approval_conversation_id.get()
    if db is None or not conversation_id:
        return None
    try:
        row = await db.q().fetchrow(
            "SELECT user_id FROM conversations WHERE id = $1", UUID(str(conversation_id))
        )
    except Exception:
        return None
    if row is None:
        return None
    return BROWSER.session_of(str(row["user_id"]))


async def _submit_form_rows(args: SubmitFormArgs, db: Any) -> list[dict[str, str]]:
    """The approval card: page, button, and every field with secrets masked."""
    session = await _card_session(db)
    rows = [
        {"label": "누를 버튼", "value": args.label},
        {"label": "폼 해시", "value": args.form_hash[:12] + "…"},
    ]
    if session is not None:
        form = sanitize_form(await session.form_state())
        for field in form["fields"]:
            rows.append({"label": field["label"], "value": field["value"], "verbatim": True})
    rows.append(
        {
            "label": "되돌릴 수 없어요",
            "value": "누르면 사이트에 바로 보내져요. 보낸 뒤에는 여기서 취소할 수 없어요.",
        }
    )
    return rows


async def _submit_form_screenshot(args: SubmitFormArgs, db: Any) -> bytes | None:
    """H-23: the page with password/OTP/card fields masked, for the approval card."""
    session = await _card_session(db)
    if session is None:
        return None
    try:
        jpeg, _text = await session.screenshot_for_ai()
    except Exception:
        return None
    return jpeg


async def _approved_submit(ctx: ToolContext, args: SubmitFormArgs, approval_id: str) -> bool:
    """The card must exist, be approved for this exact snapshot and form hash."""
    if ctx.db is None:
        return True
    try:
        row = await ctx.db.q().fetchrow(
            "SELECT status, tool_name, tool_args FROM approvals WHERE id = $1 AND user_id = $2",
            UUID(approval_id),
            UUID(str(ctx.user_id)),
        )
    except Exception:
        return False
    if row is None or row["status"] != "APPROVED" or row["tool_name"] != "submit_form":
        return False
    payload = row["tool_args"]
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except ValueError:
            return False
    if not isinstance(payload, dict):
        return False
    return (
        payload.get("snapshot_id") == args.snapshot_id
        and payload.get("form_hash") == args.form_hash
        and payload.get("label") == args.label
    )


async def fill_form(ctx: ToolContext, args: FillFormArgs) -> dict[str, Any]:
    return await gateway_for(BROWSER).fill_form(ctx, args.snapshot_id, args.fields)


async def submit_form(ctx: ToolContext, args: SubmitFormArgs) -> dict[str, Any]:
    approval_id = approval_id_for(str(ctx.job_id), str(ctx.tool_call_id))
    if not await _approved_submit(ctx, args, approval_id):
        return {"status": "refused", "reason": "APPROVAL_REQUIRED"}
    return await gateway_for(BROWSER).submit_form(
        ctx,
        snapshot_id=args.snapshot_id,
        label=args.label,
        expected_form_hash=args.form_hash,
        approval_id=approval_id,
    )


async def view_page(ctx: ToolContext, _args: ViewPageArgs) -> dict[str, Any]:
    gateway = gateway_for(BROWSER)
    if isinstance(gateway, BrowserGateway):
        return await gateway.view(BROWSER.session_of(ctx.user_id))
    return await gateway.view(ctx)


def _start_handover(session: SiteSession | None) -> None:
    # The live-view token only lives long enough to open the view; the user keeps the tab longer.
    if session is None:
        return
    session.handover_until = utcnow() + timedelta(minutes=HANDOVER_MINUTES)


async def _record_handover(ctx: ToolContext) -> ent.Operation | None:
    if getattr(ctx, "db", None) is None:
        return None
    try:
        now = utcnow()
        op = ent.Operation(
            id=uuid4(), user_id=UUID(str(ctx.user_id)), type=ent.OP_BROWSER_HANDOVER,
            status=ent.OP_NEEDS_INPUT,
            input_request=ent.InputRequest(
                code="HANDOVER",
                message="화면을 넘겨받았어요. 다 끝나면 완료를 눌러 주세요.",
                fields=[ent.InputField(name="done", label="완료", type="BOOLEAN")]),
            created_at=now, updated_at=now)
        await OperationStore(ctx.db).create(op)
    except Exception:
        logging.getLogger(__name__).warning("failed to record browser handover operation")
        return None
    return op


async def request_live_view(ctx: ToolContext, _args: LiveViewArgs) -> dict[str, Any]:
    gateway = gateway_for(BROWSER)
    if isinstance(gateway, BrowserGateway):
        return {"status": "unsupported", "reason": "CLOUDFLARE_NOT_CONFIGURED"}
    result = await gateway.live_view(ctx)
    if result.get("status") == "live_view":
        _start_handover(BROWSER.session_of(ctx.user_id))
        op = await _record_handover(ctx)
        if op is not None:
            result = {**result, "operationId": str(op.id)}
    return result


_AUDIT_OUTCOMES = {
    "ok": "ok",
    "submitted": "submitted",
    "needs_approval": "ok",
    "not_allowed": "refused",
    "refused": "refused",
    "bad_element": "refused",
    "no_session": "refused",
    "click_failed": "error",
    "left_site": "left_site",
    "blocked": "blocked",
    "changed": "changed",
}
_AUDIT_REFUSALS = {
    "captcha": "CAPTCHA",
    "extra_auth": "EXTRA_AUTH",
    "not_allowed": "NOT_ALLOWED",
    "bad_element": "BAD_ELEMENT",
    "no_session": "NO_SESSION",
    "click_failed": "CLICK_FAILED",
    "FORBIDDEN_ACTION": "FORBIDDEN_ACTION",
}


def _audit_site(action: str) -> Callable[[ToolContext, BaseModel, dict], Awaitable[None]]:
    """I-10 for the legacy site tools: action, label and outcome only, never input values."""

    async def audit(ctx: ToolContext, args: BaseModel, result: dict) -> None:
        from app.browser.gateway import record_action

        status = str(result.get("status") or "")
        if action == "submit" and result.get("submitted"):
            outcome = "submitted"
        elif action == "fill_secret":
            outcome = "ok" if result.get("filled") else "refused"
        else:
            outcome = _AUDIT_OUTCOMES.get(status, "error")
        reason = result.get("reason")
        refusal = _AUDIT_REFUSALS.get(str(reason))
        if outcome == "refused" and refusal is None:
            refusal = _AUDIT_REFUSALS.get(status, "REFUSED")
        session = BROWSER.session_of(ctx.user_id)
        url = result.get("url")
        if not isinstance(url, str) and session is not None:
            url = str(session.page.url)
        label = getattr(args, "label", None)
        if not label:
            label = result.get("label")
        fields = getattr(args, "fields", None)
        field_labels = [field.label for field in fields] if isinstance(fields, list) else None
        approval_id = (
            approval_id_for(str(ctx.job_id), str(ctx.tool_call_id)) if action == "submit" else None
        )
        await record_action(
            ctx,
            action=action,
            session=session,
            url=url if isinstance(url, str) else None,
            element_label=label if isinstance(label, str) else None,
            outcome=outcome,
            refusal_reason=refusal,
            approval_id=approval_id,
            field_labels=field_labels,
        )

    return audit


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
        audit=_audit_site("click"),
    ),
    ToolSpec(
        "site_type",
        Tier.SAFE_WRITE,
        SiteTypeArgs,
        cast(ToolRun, site_type),
        lambda _args: "사이트에 입력해요",
        audit=_audit_site("type"),
    ),
    ToolSpec(
        "site_select",
        Tier.SAFE_WRITE,
        SiteSelectArgs,
        cast(ToolRun, site_select),
        lambda _args: "사이트에서 골라요",
        audit=_audit_site("select"),
    ),
    ToolSpec(
        "site_upload",
        Tier.SAFE_WRITE,
        SiteUploadArgs,
        cast(ToolRun, site_upload),
        lambda _args: "사이트에 파일을 올려요",
        audit=_audit_site("upload"),
    ),
    ToolSpec(
        "site_submit",
        Tier.RISKY_WRITE,
        SiteSubmitArgs,
        cast(ToolRun, site_submit),
        lambda _args: "사이트에서 제출해요",
        display=_site_submit_rows,
        audit=_audit_site("submit"),
    ),
    ToolSpec(
        "site_fill_secret",
        Tier.SAFE_WRITE,
        SiteFillSecretArgs,
        cast(ToolRun, site_fill_secret),
        lambda _args: "저장한 정보를 넣어요",
        audit=_audit_site("fill_secret"),
    ),
    ToolSpec(
        "site_close",
        Tier.SAFE_WRITE,
        SiteCloseArgs,
        cast(ToolRun, site_close),
        lambda _args: "사이트를 닫아요",
    ),
    ToolSpec(
        "fill_form",
        Tier.SAFE_WRITE,
        FillFormArgs,
        cast(ToolRun, fill_form),
        lambda _args: "사이트 양식을 채워요",
    ),
    ToolSpec(
        "submit_form",
        Tier.RISKY_WRITE,
        SubmitFormArgs,
        cast(ToolRun, submit_form),
        lambda _args: "사이트에서 제출해요",
        display=_submit_form_rows,
        card_args=lambda args: {
            "snapshot_id": args.snapshot_id,
            "label": args.label,
            "form_hash": args.form_hash,
        },
        card_screenshot=_submit_form_screenshot,
    ),
    ToolSpec(
        "view_page",
        Tier.READ,
        ViewPageArgs,
        cast(ToolRun, view_page),
        lambda _args: "사이트 본문을 읽어요",
    ),
    ToolSpec(
        "request_live_view",
        Tier.READ,
        LiveViewArgs,
        cast(ToolRun, request_live_view),
        lambda _args: "화면 넘겨받기를 준비해요",
    ),
]
