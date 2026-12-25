"""What a page's words and addresses mean: forms, origins, and what counts as a submit or a login."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any
from urllib.parse import urlsplit

from app.browser.site_session import (
    _MAX_LABEL,
    _SENSITIVE_LABELS,
)
from app.harness.personal.fill_secret import canonical_host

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


def _is_google(host_or_url: str) -> bool:
    host = canonical_host(host_or_url)
    if host is None:
        return False
    return bool(re.search(r"(^|\.)google\.[a-z.]+$", host))
