"""The site tools that ask before something is sent: the card, submitting and the handover."""

from __future__ import annotations

import contextlib
import json
import logging
from datetime import timedelta
from typing import Any
from uuid import UUID, uuid4

from app.browser.action_record import earlier_submit, record_intent
from app.browser.action_rules import _CLASSIFY, _forbidden, _label_text, sanitize_form
from app.browser.gateway import BrowserGateway
from app.browser.site_session import SiteSession
from app.browser.worker_client import gateway_for
from app.clock import utcnow
from app.domain import entities as ent
from app.harness.approval import approval_conversation_id, approval_id_for
from app.harness.personal import site_page
from app.harness.personal.site_args import (
    FillFormArgs,
    LiveViewArgs,
    SiteCloseArgs,
    SiteSubmitArgs,
    SubmitFormArgs,
    ViewPageArgs,
)
from app.harness.personal.site_page import _filled_fields, _refuse_page, _view
from app.harness.tools import ToolContext
from app.infrastructure.store_operations import OperationStore

HANDOVER_MINUTES = 10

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


async def _site_submit_rows(args: SiteSubmitArgs, _db: Any) -> list[dict[str, Any]]:
    """The approval card: which page, which button, and everything the form will send."""
    rows: list[dict[str, Any]] = [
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
    approval_id = approval_id_for(str(ctx.job_id), str(ctx.tool_call_id))
    unavailable = {"status": "refused", "reason": "AUDIT_UNAVAILABLE", "submitted": False, "note": _NOT_SUBMITTED}
    try:
        earlier = await earlier_submit(ctx, approval_id)
    except Exception:
        return unavailable
    if earlier is not None:
        return earlier
    session = site_page.BROWSER.session_of(ctx.user_id)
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
        await record_intent(ctx, action="submit", session=session, element_label=label, approval_id=approval_id)
    except Exception:
        return unavailable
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
    return await gateway_for(site_page.BROWSER).close(ctx)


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
    return site_page.BROWSER.session_of(str(row["user_id"]))


async def _submit_form_rows(args: SubmitFormArgs, db: Any) -> list[dict[str, Any]]:
    """The approval card: page, button, and every field with secrets masked."""
    session = await _card_session(db)
    rows: list[dict[str, Any]] = [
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
    return await gateway_for(site_page.BROWSER).fill_form(ctx, args.snapshot_id, args.fields)


async def submit_form(ctx: ToolContext, args: SubmitFormArgs) -> dict[str, Any]:
    approval_id = approval_id_for(str(ctx.job_id), str(ctx.tool_call_id))
    if not await _approved_submit(ctx, args, approval_id):
        return {"status": "refused", "reason": "APPROVAL_REQUIRED"}
    return await gateway_for(site_page.BROWSER).submit_form(
        ctx,
        snapshot_id=args.snapshot_id,
        label=args.label,
        expected_form_hash=args.form_hash,
        approval_id=approval_id,
    )


async def view_page(ctx: ToolContext, _args: ViewPageArgs) -> dict[str, Any]:
    gateway = gateway_for(site_page.BROWSER)
    if isinstance(gateway, BrowserGateway):
        return await gateway.view(site_page.BROWSER.session_of(ctx.user_id))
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
    gateway = gateway_for(site_page.BROWSER)
    if isinstance(gateway, BrowserGateway):
        return {"status": "unsupported", "reason": "CLOUDFLARE_NOT_CONFIGURED"}
    result = await gateway.live_view(ctx)
    if result.get("status") == "live_view":
        _start_handover(site_page.BROWSER.session_of(ctx.user_id))
        op = await _record_handover(ctx)
        if op is not None:
            result = {**result, "operationId": str(op.id)}
    return result
