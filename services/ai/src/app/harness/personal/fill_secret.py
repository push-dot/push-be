"""fill_secret: put a vault secret into a field of a Playwright page.

Stage 1 has no model-facing tool for this: stage 2 adds the server browser session that calls it.
The rules are the vault plan's hard limits:
- the domain comes from the browser (page.url and the URL of the frame that owns the field), never
  from the model;
- the secret's own domain must equal it exactly, for the top page and every frame above the field,
  before the value is asked for and again right before it is filled;
- only a password, a login username or a one-time-code field is filled;
- the value comes from the reveal route, goes straight to locator.fill, and is never logged,
  raised, returned or kept. The result is {filled, reason} and nothing else.
"""
from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any, Literal
from urllib.parse import quote, urlsplit
from uuid import UUID

from app.harness.core_client import CoreClient, CoreError

if TYPE_CHECKING:
    from playwright.async_api import Frame, Page

Field = Literal["password", "username", "otp"]

_FILL_TIMEOUT_MS = 5000
_TEXT_TYPES = frozenset({"", "text", "email"})
_OTP_TYPES = frozenset({"", "text", "tel", "number"})
_OTP_MAX_LENGTH = 8
_OTP_NAME_WORDS = ("otp", "code")
# The kind of secret each field belongs to, and the key of its value in the reveal answer.
_KIND_OF = {"password": "login", "username": "login", "otp": "otp"}
_REVEAL_KEY = {"password": "password", "username": "username", "otp": "code"}

_PROPS = """el => ({
  tag: el.tagName.toLowerCase(),
  type: (el.getAttribute('type') || '').toLowerCase(),
  autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
  inputmode: (el.getAttribute('inputmode') || '').toLowerCase(),
  maxlength: el.getAttribute('maxlength'),
  name: (el.getAttribute('name') || '').toLowerCase(),
  id: (el.id || '').toLowerCase(),
  disabled: !!el.disabled,
  readonly: !!el.readOnly,
})"""


def canonical_host(value: str | None) -> str | None:
    """A host in one comparable form: lowercase, punycode, no userinfo, port or trailing dot.
    None when it does not parse. A look-alike with a Cyrillic letter becomes xn--..., so it is not
    equal to the Latin name."""
    text = (value or "").strip()
    if not text:
        return None
    try:
        host = urlsplit(text if "://" in text else "//" + text).hostname
    except ValueError:
        return None
    if not host:
        return None
    try:
        return host.rstrip(".").encode("idna").decode("ascii").lower()
    except UnicodeError:
        return None


def _url_host(url: str | None) -> str | None:
    """The host of an https page. Anything else (http, about:blank, data:) has no trusted host."""
    try:
        if urlsplit((url or "").strip()).scheme.lower() != "https":
            return None
    except ValueError:
        return None
    return canonical_host(url)


def _result(filled: bool, reason: str) -> dict[str, Any]:
    return {"filled": filled, "reason": reason}


def _urls_match(domain: str, page: Page, frame: Frame | None) -> bool:
    """The top page, the field's frame and every frame between must be on the secret's domain."""
    seen = 0
    node = frame
    while node is not None and seen < 32:
        if _url_host(node.url) != domain:
            return False
        node = node.parent_frame
        seen += 1
    return _url_host(page.url) == domain


def _field_ok(field: Field, props: dict[str, Any]) -> bool:
    if props.get("tag") != "input" or props.get("disabled") or props.get("readonly"):
        return False
    kind = props.get("type", "")
    if field == "password":
        return kind == "password"
    if field == "username":
        return kind in _TEXT_TYPES and "one-time-code" not in props.get("autocomplete", "")
    if kind not in _OTP_TYPES:
        return False
    if "one-time-code" in props.get("autocomplete", ""):
        return True
    names = props.get("name", "") + " " + props.get("id", "")
    if any(word in names for word in _OTP_NAME_WORDS):
        return True
    raw = props.get("maxlength")
    try:
        limit = int(raw) if raw is not None else None
    except ValueError:
        limit = None
    short = limit is not None and 0 < limit <= _OTP_MAX_LENGTH
    return props.get("inputmode") == "numeric" and short


async def fill_secret(
    page: Page, secret_ref: str, target: Any, *, field: Field, core: CoreClient, user_id: str,
    company_id: str | None = None,
) -> dict[str, Any]:
    """Fill `target` (a Playwright Locator) with the secret's value. Returns {filled, reason}."""
    if field not in _REVEAL_KEY:
        return _result(False, "unsupported_field")
    try:
        ref = str(UUID(str(secret_ref)))
    except ValueError:
        return _result(False, "bad_secret_ref")
    path = f"/api/v1/internal/vault/secrets/{quote(ref, safe='')}"
    try:
        status = await core.call("GET", path + "/status", user_id=user_id, company_id=company_id)
    except CoreError as err:
        return _result(False, f"status_{err.status}")
    except Exception:
        return _result(False, "status_failed")
    if not status.get("exists") or status.get("kind") != _KIND_OF[field]:
        return _result(False, "secret_mismatch")
    domain = canonical_host(status.get("domain"))
    if domain is None:
        return _result(False, "secret_has_no_domain")

    try:
        handle = await target.element_handle(timeout=_FILL_TIMEOUT_MS)
        frame = await handle.owner_frame() if handle is not None else None
        if handle is None or frame is None:
            return _result(False, "field_not_found")
        if not _urls_match(domain, page, frame):
            return _result(False, "domain_mismatch")
        if not _field_ok(field, await handle.evaluate(_PROPS)):
            return _result(False, "field_not_allowed")
        url = page.url
        try:
            revealed = await core.call(
                "POST", path + "/reveal", user_id=user_id, company_id=company_id, json={"url": url})
        except CoreError as err:
            return _result(False, f"reveal_{err.code.lower() or err.status}")
        values = revealed.get("fields") if isinstance(revealed, dict) else None
        value = values.get(_REVEAL_KEY[field]) if isinstance(values, dict) else None
        if not isinstance(value, str) or not value:
            return _result(False, "no_value")
        # A redirect or a script may have moved the page while the value was fetched.
        if page.url != url or not _urls_match(domain, page, frame):
            return _result(False, "domain_changed")
        try:
            await target.fill(value, timeout=_FILL_TIMEOUT_MS)
        except Exception:
            # Playwright's message can quote what was typed: nothing of it is kept.
            return _result(False, "fill_failed")
        finally:
            value = ""
            revealed = {}
            values = None
        return _result(True, "ok")
    except Exception:
        logging.getLogger(__name__).warning("fill_secret failed before filling")
        return _result(False, "browser_error")
