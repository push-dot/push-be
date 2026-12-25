"""Model tools for the per-user site browser.

The model opens one site, sees a snapshot of its elements and moves by index. It never sees an
input value: login fields are filled only by fill_secret, after the user approved the secret use.
A captcha or extra-auth step stops the run, and a page that leaves the site is not used.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any, cast

from pydantic import BaseModel

from app.harness.approval import approval_id_for
from app.harness.personal import site_page
from app.harness.personal.site_args import (
    FillFormArgs,
    LiveViewArgs,
    SiteClickArgs,
    SiteCloseArgs,
    SiteFillSecretArgs,
    SiteOpenArgs,
    SiteSelectArgs,
    SiteSubmitArgs,
    SiteTypeArgs,
    SiteUploadArgs,
    SubmitFormArgs,
    ViewPageArgs,
)
from app.harness.personal.site_page import (
    site_click,
    site_fill_secret,
    site_open,
    site_select,
    site_type,
    site_upload,
)
from app.harness.personal.site_submit import (
    _site_submit_rows,
    _submit_form_rows,
    _submit_form_screenshot,
    fill_form,
    request_live_view,
    site_close,
    site_submit,
    submit_form,
    view_page,
)
from app.harness.policy import Tier
from app.harness.tools import ToolContext, ToolSpec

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
        session = site_page.BROWSER.session_of(ctx.user_id)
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
