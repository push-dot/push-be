"""The record of each site action: action, label and outcome only."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

from pydantic import BaseModel

from app.harness.approval import approval_id_for
from app.harness.personal import site_page
from app.harness.tools import ToolContext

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


def _audit_site(action: str) -> Callable[[ToolContext, BaseModel, dict[str, Any]], Awaitable[None]]:
    """I-10 for the legacy site tools: action, label and outcome only, never input values."""

    async def audit(ctx: ToolContext, args: BaseModel, result: dict[str, Any]) -> None:
        from app.browser.action_record import record_action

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
