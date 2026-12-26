"""The single policy gate for browser actions (H-21, J-16, H-23, J-29, J-40).

Every browser action goes through here: the bound site and the latest snapshot generation must
match, a captcha or extra-auth step stops the action, and a submit must carry the form hash the
user approved. Low-level element indexes never come from the model for the high-level tools:
fill_form names fields by label and submit_form names the button by label.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import ipaddress
import logging
import re
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from app.browser.action_record import earlier_submit, record_action, record_intent
from app.browser.action_rules import (
    _CLASSIFY,
    _MAX_FIELDS,
    _MAX_VALUE,
    _forbidden,
    _forbidden_path,
    _is_google,
    _label_text,
    _submit_like,
    form_hash,
    normalize_origin,
    sanitize_form,
    sensitive_label,
)
from app.browser.site_browser import BrowserBusy, SiteBrowser
from app.browser.site_session import SiteSession
from app.clock import utcnow
from app.harness.personal.fill_secret import canonical_host
from app.ingest.web_address import _resolve_public, is_public_ip
from app.ingest.web_text import _html_to_text

_log = logging.getLogger(__name__)

class BrowserGateway:
    """Policy + operations for one process's local Playwright browser."""

    def __init__(self, browser: SiteBrowser):
        self.browser = browser

    def session_of(self, user_id: str) -> SiteSession | None:
        return self.browser.session_of(user_id)

    async def open(self, ctx: Any, domain: str) -> dict[str, Any]:
        host = canonical_host(domain)
        if host is None or _is_google(host) or _forbidden_path(domain):
            return {"status": "refused"}
        existing = self.browser.session_of(ctx.user_id)
        if existing is not None:
            await existing.close()
        try:
            session = await self.browser.open(ctx.user_id, host, ctx.core)
        except BrowserBusy:
            return {"status": "busy"}
        await session.page.route("**/*", guard_private_navigation)
        blocked = await self.guard(session)
        if blocked is not None:
            return blocked
        return await self.snapshot(session)

    async def snapshot(self, session: SiteSession) -> dict[str, Any]:
        snap = await session.snapshot()
        form = sanitize_form(await session.form_state())
        snapshot_id = uuid4().hex
        session._snapshot_id = snapshot_id
        return {
            "status": "ok",
            **snap,
            "snapshot_id": snapshot_id,
            "form": form,
            "form_hash": form_hash(form),
        }

    async def guard(
        self, session: SiteSession | None, snapshot_id: str | None = None
    ) -> dict[str, Any] | None:
        """The one gate every action passes: handover, site, blocker, then snapshot generation."""
        if session is None:
            return {"status": "no_session"}
        in_handover = getattr(session, "in_handover", None)
        if callable(in_handover) and in_handover(utcnow()):
            return {"status": "refused", "reason": "HANDOVER"}
        if not session.on_site():
            return {"status": "left_site"}
        if _forbidden_path(str(session.page.url)):
            return {"status": "not_allowed"}
        if _is_google(str(session.page.url)):
            return {"status": "blocked", "reason": "extra_auth"}
        blocker = await session.blocker()
        if blocker is not None:
            return {"status": "blocked", "reason": blocker}
        if snapshot_id is not None and snapshot_id != getattr(session, "_snapshot_id", None):
            return {**(await self.snapshot(session)), "status": "changed"}
        return None

    async def fill_form(self, ctx: Any, snapshot_id: str, fields: dict[str, str]) -> dict[str, Any]:
        session = self.browser.session_of(ctx.user_id)
        refused = await self.guard(session, snapshot_id)
        if refused is not None:
            return refused
        assert session is not None
        if not isinstance(fields, dict) or not fields or len(fields) > _MAX_FIELDS:
            return {"status": "refused", "reason": "BAD_FIELDS"}
        clean: dict[str, str] = {}
        for label, value in fields.items():
            name = _label_text(label)
            if not name or not isinstance(value, str) or len(value) > _MAX_VALUE:
                return {"status": "refused", "reason": "BAD_FIELDS"}
            if sensitive_label(name):
                return {"status": "refused", "reason": "SECRET_FIELD", "label": name}
            clean[name] = value
        try:
            await record_intent(
                ctx,
                action="fill",
                session=session,
                url=str(session.page.url),
                outcome="attempted",
                snapshot_id=snapshot_id,
                field_labels=list(clean),
            )
        except Exception as err:
            _log.warning(
                "browser fill refused: intent audit unavailable (%s)", type(err).__name__
            )
            return {"status": "refused", "reason": "AUDIT_UNAVAILABLE"}
        for label, value in clean.items():
            result = await session.fill_label(label, value)
            if not result.get("ok"):
                return {
                    "status": "refused",
                    "reason": str(result.get("reason") or "BAD_ELEMENT"),
                    "label": label,
                }
        snap = await self.snapshot(session)
        await record_action(
            ctx,
            action="fill",
            session=session,
            url=snap.get("url"),
            outcome="ok",
            snapshot_id=snap["snapshot_id"],
            field_labels=list(clean),
        )
        return snap

    async def submit_form(
        self,
        ctx: Any,
        *,
        snapshot_id: str,
        label: str,
        expected_form_hash: str,
        approval_id: str,
    ) -> dict[str, Any]:
        # Before the page is looked for: after a restart it is gone, and the click may have happened.
        try:
            earlier = await earlier_submit(ctx, approval_id)
        except Exception:
            return {"status": "refused", "reason": "AUDIT_UNAVAILABLE"}
        if earlier is not None:
            return earlier
        session = self.browser.session_of(ctx.user_id)
        refused = await self.guard(session, snapshot_id)
        if refused is not None:
            return refused
        assert session is not None
        label = _label_text(label)
        current_form = sanitize_form(await session.form_state())
        current_hash = form_hash(current_form)
        if not hmac.compare_digest(current_hash, str(expected_form_hash or "")):
            snap = await self.snapshot(session)
            return {**snap, "status": "changed"}
        index = session.find_label(label)
        info: dict[str, Any] = {}
        if index is not None:
            locator = session.element(index)
            if locator is not None:
                try:
                    raw = await locator.evaluate(_CLASSIFY)
                    info = raw if isinstance(raw, dict) else {}
                except Exception:
                    info = {}
        if index is None or not info:
            return {"status": "bad_element"}
        if (
            _forbidden(str(info.get("label") or ""))
            or _forbidden(label)
            or _forbidden_path(str(session.page.url))
        ):
            await record_action(
                ctx,
                action="submit",
                session=session,
                url=str(session.page.url),
                element_label=label,
                outcome="refused",
                refusal_reason="FORBIDDEN_ACTION",
                approval_id=approval_id,
            )
            return {"status": "refused", "reason": "FORBIDDEN_ACTION"}
        if not _submit_like(info, label):
            return {"status": "bad_element"}
        locator = session.element(index)
        if locator is None:
            return {"status": "bad_element"}
        try:
            await record_intent(
                ctx,
                action="submit",
                session=session,
                url=str(session.page.url),
                element_label=label,
                outcome="attempted",
                approval_id=approval_id,
                snapshot_id=snapshot_id,
                form_hash=current_hash,
            )
        except Exception as err:
            _log.warning(
                "browser submit refused: intent audit unavailable (%s)", type(err).__name__
            )
            return {"status": "refused", "reason": "AUDIT_UNAVAILABLE"}
        try:
            await locator.click(timeout=10000)
        except Exception:
            return {"status": "click_failed"}
        with contextlib.suppress(Exception):  # a slow page is read as it is
            await session.page.wait_for_load_state("domcontentloaded", timeout=15000)
        if not session.on_site():
            await record_action(
                ctx,
                action="submit",
                session=session,
                url=str(session.page.url),
                element_label=label,
                outcome="left_site",
                approval_id=approval_id,
            )
            return {"status": "left_site", "submitted": True}
        snap = await self.snapshot(session)
        await record_action(
            ctx,
            action="submit",
            session=session,
            url=snap.get("url"),
            element_label=label,
            outcome="submitted",
            approval_id=approval_id,
            snapshot_id=snap["snapshot_id"],
            form_hash=current_hash,
        )
        return {**snap, "status": "submitted", "submitted": True}

    async def view(self, session: SiteSession | None) -> dict[str, Any]:
        if session is None:
            return {"status": "no_session"}
        page = session.page
        try:
            html = await page.content()
            text = _html_to_text(html)
        except Exception:
            text = ""
        frames = []
        for frame in getattr(page, "frames", []):
            origin = normalize_origin(str(getattr(frame, "url", "") or ""))
            if origin:
                frames.append({"url": str(frame.url), "origin": origin})
        return {
            "status": "ok",
            "url": str(page.url),
            "origin": normalize_origin(str(page.url)),
            "frames": frames,
            "text": re.sub(r"\s+", " ", text).strip()[:8000],
        }

    async def close(self, ctx: Any) -> dict[str, Any]:
        session = self.browser.session_of(ctx.user_id)
        if session is None:
            return {"status": "no_session"}
        await session.close()
        await record_action(ctx, action="close", session=session, outcome="ok")
        return {"status": "closed"}


async def guard_private_navigation(route: Any) -> None:
    """Abort a navigation (each redirect hop included) to a non-public address."""
    request = route.request
    if not request.is_navigation_request():
        await route.continue_()
        return
    try:
        host = urlsplit(request.url).hostname or ""
    except ValueError:
        host = ""
    if not host:
        await route.continue_()
        return
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        try:
            await asyncio.to_thread(_resolve_public, host)
        except Exception:
            await route.abort("blockedbyclient")
            return
    else:
        if not is_public_ip(ip):
            await route.abort("blockedbyclient")
            return
    await route.continue_()
