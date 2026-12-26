"""The rows and audit events of browser actions."""

from __future__ import annotations

import logging
import re
from typing import Any
from urllib.parse import urlsplit

from app.browser.action_rules import _MAX_FIELDS, normalize_origin
from app.browser.page_scripts import _MAX_LABEL
from app.browser.site_session import SiteSession
from app.config import site_writes_off
from app.domain.storable import storable_text
from app.harness.personal.fill_secret import canonical_host

SUBMIT_UNKNOWN = {
    "error": "RESULT_UNKNOWN",
    "note": "눌렀는지 결과를 알 수 없어요. 다시 누르지 말고, 사이트 페이지를 직접 확인해 달라고 사용자에게 말해요.",
}
_EARLIER = (
    "SELECT bool_or(outcome = 'attempted') AS tried, bool_or(outcome = 'submitted') AS submitted, "
    "bool_or(outcome = 'left_site') AS left_site FROM browser_actions "
    "WHERE user_id = $1 AND approval_id = $2 AND action = 'submit'"
)


async def earlier_submit(ctx: Any, approval_id: str) -> dict[str, Any] | None:
    """What to answer when this approval was already taken to the click; None when it was not."""
    db = getattr(ctx, "db", None)
    if db is None:
        return None
    row = await db.q().fetchrow(_EARLIER, _uuid(ctx.user_id), _uuid(approval_id))
    if row is None or not row["tried"]:
        return None
    for status in ("left_site", "submitted"):
        if row[status]:
            return {"status": status, "submitted": True}
    return dict(SUBMIT_UNKNOWN)


async def record_action(
    ctx: Any,
    *,
    action: str,
    session: SiteSession | None = None,
    url: str | None = None,
    element_label: str | None = None,
    outcome: str = "ok",
    refusal_reason: str | None = None,
    approval_id: str | None = None,
    snapshot_id: str | None = None,
    form_hash: str | None = None,
    field_labels: list[str] | None = None,
) -> None:
    """I-10: append one browser_actions row and one audit event. Input values never go in. Where the
    Bot only reads sites there is no row: the audit event names the host alone."""
    from app.audit import AuditActor, record_audit_event

    db = getattr(ctx, "db", None)
    if db is None:
        return
    target = url or (str(session.page.url) if session is not None else "")
    host = canonical_host(target) or ""
    path = ""
    try:
        path = urlsplit(target).path[:300]
    except ValueError:
        path = ""
    if not site_writes_off():
        try:
            await db.q().execute(
                "INSERT INTO browser_actions (user_id, conversation_id, job_id, action, origin, path, "
                "element_label, outcome, refusal_reason, approval_id, snapshot_id, form_hash, "
                "field_labels) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
                _uuid(ctx.user_id),
                _uuid(getattr(ctx, "conversation_id", None)),
                str(getattr(ctx, "job_id", "") or "")[:80] or None,
                action[:40],
                (normalize_origin(target) or f"https://{host}")[:300],
                path,
                (element_label or "")[:_MAX_LABEL] or None,
                outcome[:40],
                refusal_reason,
                _uuid(approval_id),
                (snapshot_id or "")[:80] or None,
                form_hash if form_hash and re.fullmatch(r"[0-9a-f]{64}", form_hash) else None,
                # An array goes past the connection's text codec.
                [storable_text(str(label))[:_MAX_LABEL] for label in (field_labels or [])][:_MAX_FIELDS],
            )
        except Exception as exc:
            logging.getLogger(__name__).warning(
                "browser action row not written: %s", type(exc).__name__)
            return
    try:
        await record_audit_event(
            db,
            event_code=f"browser.{action}"[:120],
            trigger="bot_turn",
            step="tool.execute",
            actor=AuditActor("bot_turn", user_id=ctx.user_id),
            target_id=host[:200] or None,
            args={"action": action, "fields": field_labels or []},
            refusal_reason=refusal_reason,
        )
    except Exception as exc:
        logging.getLogger(__name__).warning("browser audit not written: %s", type(exc).__name__)
        return


async def record_intent(
    ctx: Any,
    *,
    action: str,
    session: SiteSession | None = None,
    url: str | None = None,
    element_label: str | None = None,
    outcome: str = "attempted",
    refusal_reason: str | None = None,
    approval_id: str | None = None,
    snapshot_id: str | None = None,
    form_hash: str | None = None,
    field_labels: list[str] | None = None,
) -> None:
    """Fail-closed: append the attempted row and its audit event before acting.

    Unlike record_action this never swallows a DB error, so the caller can refuse to act.
    """
    from app.audit import AuditActor, record_audit_event

    db = getattr(ctx, "db", None)
    if db is None:
        return
    target = url or (str(session.page.url) if session is not None else "")
    host = canonical_host(target) or ""
    path = ""
    try:
        path = urlsplit(target).path[:300]
    except ValueError:
        path = ""
    await db.q().execute(
        "INSERT INTO browser_actions (user_id, conversation_id, job_id, action, origin, path, "
        "element_label, outcome, refusal_reason, approval_id, snapshot_id, form_hash, "
        "field_labels) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
        _uuid(ctx.user_id),
        _uuid(getattr(ctx, "conversation_id", None)),
        str(getattr(ctx, "job_id", "") or "")[:80] or None,
        action[:40],
        (normalize_origin(target) or f"https://{host}")[:300],
        path,
        (element_label or "")[:_MAX_LABEL] or None,
        outcome[:40],
        refusal_reason,
        _uuid(approval_id),
        (snapshot_id or "")[:80] or None,
        form_hash if form_hash and re.fullmatch(r"[0-9a-f]{64}", form_hash) else None,
        # An array goes past the connection's text codec.
                [storable_text(str(label))[:_MAX_LABEL] for label in (field_labels or [])][:_MAX_FIELDS],
    )
    await record_audit_event(
        db,
        event_code=f"browser.{action}"[:120],
        trigger="bot_turn",
        step="tool.execute",
        actor=AuditActor("bot_turn", user_id=ctx.user_id),
        target_id=host[:200] or None,
        args={"action": action, "fields": field_labels or []},
        refusal_reason=refusal_reason,
    )


def _uuid(value: object) -> object | None:
    if value is None or value == "":
        return None
    try:
        from uuid import UUID

        return value if isinstance(value, UUID) else UUID(str(value))
    except (TypeError, ValueError, AttributeError):
        return None
