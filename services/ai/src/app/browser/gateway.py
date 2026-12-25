"""The single policy gate for browser actions (H-21, J-16, H-23, J-29, J-40).

Every browser action goes through here: the bound site and the latest snapshot generation must
match, a captcha or extra-auth step stops the action, and a submit must carry the form hash the
user approved. Low-level element indexes never come from the model for the high-level tools:
fill_form names fields by label and submit_form names the button by label.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import hmac
import ipaddress
import json
import logging
import re
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from app.browser.site_session import (
    _MAX_LABEL,
    _SENSITIVE_LABELS,
    BrowserBusy,
    SiteBrowser,
    SiteSession,
)
from app.clock import utcnow
from app.config import site_writes_off
from app.domain.storable import storable_text
from app.harness.personal.fill_secret import canonical_host
from app.ingest.web_address import _resolve_public, is_public_ip
from app.ingest.web_text import _html_to_text

_log = logging.getLogger(__name__)

_SUBMIT_WORDS = (
    "지원",
    "제출",
    "신청",
    "삭제",
    "저장",
    "보내기",
    "전송",
    "등록",
    "submit",
    "apply",
    "send",
    "delete",
    "remove",
    "save",
    "confirm",
)
_LOGIN_WORDS = ("로그인", "login", "sign in")
_GOOGLE_LOGIN_WORDS = ("google", "구글")
_FORBIDDEN_WORDS = (
    "탈퇴",
    "회원탈퇴",
    "해지",
    "결제",
    "구매",
    "주문",
    "충전",
    "pay",
    "buy",
    "purchase",
    "order",
    "checkout",
    "withdraw",
    "unsubscribe",
    "delete account",
    "deactivate",
)
_CLASSIFY = """el => {
  const pick = value => typeof value === 'string' && value.trim() ? value : '';
  const tag = el.tagName.toLowerCase();
  const named = pick(el.getAttribute('aria-label')) || pick(el.getAttribute('placeholder'))
    || pick(el.getAttribute('name'));
  const label = (tag === 'input' || tag === 'textarea' || tag === 'select')
    ? named
    : pick(el.getAttribute('aria-label')) || pick(el.innerText)
      || pick(el.getAttribute('placeholder')) || pick(el.getAttribute('name'));
  const form = el.form || (el.closest ? el.closest('form') : null);
  return {
    tag: tag,
    type: (el.getAttribute('type') || '').toLowerCase(),
    label: label,
    href: el.tagName.toLowerCase() === 'a' ? (el.getAttribute('href') || '') : '',
    formId: form && form.dataset.pushVault ? form.dataset.pushVault : '',
    inForm: !!form,
  };
}"""
_MAX_FIELDS = 40
_MAX_VALUE = 2000


def normalize_origin(url: str) -> str | None:
    """scheme://host[:port] in one comparable form, or None for a non-http URL."""
    try:
        parts = urlsplit((url or "").strip())
        if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
            return None
        host = parts.hostname.rstrip(".").encode("idna").decode("ascii").lower()
        port = parts.port
    except (ValueError, UnicodeError):
        return None
    default = 443 if parts.scheme.lower() == "https" else 80
    return f"{parts.scheme.lower()}://{host}" + (f":{port}" if port and port != default else "")


def sensitive_label(label: str) -> bool:
    low = (label or "").lower()
    return any(word in low for word in _SENSITIVE_LABELS)


def sanitize_form(raw: object) -> dict[str, Any]:
    """Normalize the page's form reading: secrets keep presence/length, never a value."""
    data = raw if isinstance(raw, dict) else {}
    fields = data.get("fields")
    out: list[dict[str, Any]] = []
    for item in fields[:_MAX_FIELDS] if isinstance(fields, list) else []:
        if not isinstance(item, dict):
            continue
        label = re.sub(r"\s+", " ", str(item.get("label") or "")).strip()[:_MAX_LABEL]
        if not label:
            continue
        raw_kind = str(item.get("kind") or "text")
        secret = raw_kind == "secret" or sensitive_label(label)
        value = str(item.get("value") or "")[:500]
        if secret:
            present = item.get("present") is True or bool(value)
            length = item.get("length")
            length = length if isinstance(length, int) and 0 <= length <= 1000 else len(value)
            out.append(
                {
                    "label": label,
                    "kind": "secret",
                    "value": "••••" if present else "",
                    "present": present,
                    "length": length,
                }
            )
            continue
        kind = raw_kind if raw_kind in ("select", "check") else "text"
        out.append({"label": label, "kind": kind, "value": value})
    url = data.get("url")
    return {"url": url if isinstance(url, str) else "", "fields": out}


def canonical_form(form: dict[str, Any]) -> str:
    fields = []
    for field in form.get("fields") or []:
        if field.get("kind") == "secret":
            fields.append(
                {
                    "label": field.get("label"),
                    "kind": "secret",
                    "value": field.get("value"),
                    "present": field.get("present") is True,
                    "length": int(field.get("length") or 0),
                }
            )
        else:
            fields.append(
                {
                    "label": field.get("label"),
                    "kind": field.get("kind"),
                    "value": field.get("value"),
                }
            )
    return json.dumps(
        {"url": form.get("url") or "", "fields": fields}, ensure_ascii=False, separators=(",", ":")
    )


def form_hash(form: dict[str, Any]) -> str:
    return hashlib.sha256(canonical_form(form).encode()).hexdigest()


def _forbidden(label: str) -> bool:
    """An action the owner never delegates: paying, buying, ordering, leaving, withdrawing."""
    low = re.sub(r"\s+", " ", label or "").strip().lower()
    return any(word in low for word in _FORBIDDEN_WORDS)


def _forbidden_path(url: str) -> bool:
    text = (url or "").strip()
    if not text:
        return False
    try:
        path = (
            urlsplit(text).path
            if text.startswith("/")
            else urlsplit(text if "://" in text else f"//{text}").path
        )
    except ValueError:
        return False
    low = path.lower()
    return any(word in low for word in _FORBIDDEN_WORDS)


def _navigation_link(info: dict[str, Any]) -> bool:
    href = str(info.get("href") or "").strip()
    if not href or href.startswith("#"):
        return False
    return not href.lower().startswith("javascript:")


def _submit_like(info: dict[str, Any], label: str) -> bool:
    tag = info.get("tag")
    kind = info.get("type") or ""
    if tag == "button" and kind in ("", "submit") and info.get("inForm"):
        return True
    if tag == "input" and kind in ("submit", "image"):
        return True
    if tag == "a" and _navigation_link(info):
        return False
    low = (label or "").lower()
    return any(word in low for word in _SUBMIT_WORDS)


def _login_submit(
    submit_like: bool, info: dict[str, Any], label: str, login_forms: set[str]
) -> bool:
    if not (submit_like and info.get("inForm") and info.get("formId") in login_forms):
        return False
    low = (label or "").lower()
    for word in _LOGIN_WORDS:
        low = low.replace(word, "")
    return not any(word in low for word in _SUBMIT_WORDS)


def _google_login(label: str) -> bool:
    low = re.sub(r"\s+", " ", label or "").strip().lower()
    return any(word in low for word in _GOOGLE_LOGIN_WORDS) and any(
        word in low for word in _LOGIN_WORDS
    )


def _label_text(raw: object) -> str:
    return re.sub(r"\s+", " ", str(raw or "")).strip()[:_MAX_LABEL]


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


def _is_google(host_or_url: str) -> bool:
    host = canonical_host(host_or_url)
    if host is None:
        return False
    return bool(re.search(r"(^|\.)google\.[a-z.]+$", host))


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
