"""Per-user site browser sessions for the vault.

One SiteBrowser owns one lazily launched headless Chromium for the process. A session is one
site's browser context, loaded from the cookies core stores encrypted and saved back on close.
Nothing here is model-facing: the next stage adds the tools. The rules are the vault plan's hard
limits:
- a Google domain is refused, and no google.* cookie is ever loaded, kept or stored;
- one user has one open session and the process has three;
- a captcha or an extra-auth step stops the caller, it is never solved or bypassed;
- screenshots mask every secret field before the bytes leave, and page text has no input values.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import time
from datetime import UTC, datetime
from typing import Any
from urllib.parse import quote, urlsplit

from app.config import site_writes_off
from app.framework.tasks import spawn
from app.harness.core_client import CoreError
from app.harness.personal.fill_secret import _PROPS, _field_ok, _url_host, canonical_host

_GOOGLE_HOST = re.compile(r"(^|\.)google\.[a-z.]+$")
_IDLE_TTL = 300.0
_MAX_SESSIONS = 3
_GOTO_TIMEOUT_MS = 30000
_MASK_SELECTORS = (
    'input[type="password" i]',
    'input[autocomplete~="one-time-code"]',
    'input[autocomplete^="cc-"]',
)
_CAPTCHA_FRAMES = ("recaptcha", "hcaptcha", "challenges.cloudflare.com")
_CAPTCHA_TEXT = ("보안문자", "자동입력 방지", "i'm not a robot")
_EXTRA_AUTH_TEXT = ("2단계 인증", "추가 인증", "본인 확인")
_TYPE_REFUSED = frozenset({"file", "checkbox", "radio", "hidden", "submit", "image"})
_CHECKED_LABEL = "선택함"
_UNCHECKED_LABEL = "선택 " + "안 함"
_ELEMENT_SELECTOR = "a, button, input, textarea, select, [role=button]"
_MAX_ELEMENTS = 60
_MAX_LABEL = 80
_MAX_TEXT = 4000
_SENSITIVE_LABELS = (
    "주민등록",
    "주민번호",
    "계좌",
    "카드번호",
    "비밀번호",
    "인증번호",
    "password",
    "one-time-code",
    "account number",
    "routing number",
    "cvv",
    "cvc",
)
_ELEMENT_TAG = "el => el.tagName.toLowerCase()"
_FIELD_INFO = """el => ({
  tag: el.tagName.toLowerCase(),
  type: (el.getAttribute('type') || '').toLowerCase(),
  label: el.getAttribute('aria-label') || el.getAttribute('placeholder')
    || el.getAttribute('name') || '',
  inForm: !!el.form,
})"""
_MASK_LABELS = r"""() => {
  const words = __WORDS__;
  let count = 0;
  for (const el of document.querySelectorAll('input, textarea')) {
    const label = ((el.getAttribute('aria-label') || '') + ' '
      + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('name') || '')
      + ' ' + (el.id || '')).toLowerCase();
    if (words.some(word => label.includes(word))) {
      el.setAttribute('data-push-mask', '1');
      count += 1;
    }
  }
  return count;
}""".replace("__WORDS__", json.dumps(_SENSITIVE_LABELS))
# Form values for the approval hash. Secret values stay in the page: only presence and length
# come back, so a changed password is caught without reading it.
_FORM_STATE = r"""() => {
  const pick = value => typeof value === 'string' && value.trim() ? value : '';
  const labelOf = el => {
    const tag = el.tagName.toLowerCase();
    const named = pick(el.getAttribute('aria-label')) || pick(el.getAttribute('placeholder'))
      || pick(el.getAttribute('name'));
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return named;
    return pick(el.getAttribute('aria-label')) || pick(el.innerText)
      || pick(el.getAttribute('placeholder')) || pick(el.getAttribute('name'));
  };
  const words = __WORDS__;
  const isSecret = (el, label) => {
    const type = (el.getAttribute('type') || '').toLowerCase();
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (type === 'password' || ac.includes('one-time-code') || ac.startsWith('cc-')) return true;
    const low = (label + ' ' + (el.getAttribute('name') || '') + ' ' + (el.id || '')).toLowerCase();
    return words.some(word => low.includes(word));
  };
  const fields = [];
  for (const el of document.querySelectorAll('input, textarea, select')) {
    if (fields.length >= 40) break;
    if (el.disabled) continue;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (['hidden', 'submit', 'button', 'image', 'file', 'reset'].includes(type)) continue;
    const label = labelOf(el).replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!label) continue;
    const secret = isSecret(el, label);
    let value = '';
    if (tag === 'select') value = el.options[el.selectedIndex]
      ? el.options[el.selectedIndex].label : '';
    else if (type === 'checkbox' || type === 'radio') value = el.checked ? 'checked' : 'unchecked';
    else value = el.value || '';
    const kind = secret ? 'secret' : tag === 'select' ? 'select'
      : (type === 'checkbox' || type === 'radio') ? 'check' : 'text';
    const entry = { label, kind,
      value: secret ? (value ? '••••' : '') : String(value).slice(0, 500) };
    if (secret) { entry.present = !!value; entry.length = String(value).length; }
    fields.push(entry);
  }
  return { url: location.href, fields };
}""".replace("__WORDS__", json.dumps(_SENSITIVE_LABELS))
_ELEMENT_LABEL = """el => {
  const pick = value => typeof value === 'string' && value.trim() ? value : '';
  const tag = el.tagName.toLowerCase();
  const named = pick(el.getAttribute('aria-label')) || pick(el.getAttribute('placeholder'))
    || pick(el.getAttribute('name'));
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return named;
  return pick(el.getAttribute('aria-label')) || pick(el.innerText)
    || pick(el.getAttribute('placeholder')) || pick(el.getAttribute('name'));
}"""
_IFRAME_SRCS = """() => Array.from(document.querySelectorAll('iframe'))
  .map(frame => frame.getAttribute('src') || '')"""
_PAGE_TEXT = """() => {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-100000px;top:0;width:1000px;';
  const clone = document.body.cloneNode(true);
  clone.querySelectorAll('input, textarea, select, script, style, noscript, template')
    .forEach(el => el.remove());
  host.appendChild(clone);
  document.documentElement.appendChild(host);
  const text = host.innerText || '';
  host.remove();
  return text;
}"""

_log = logging.getLogger(__name__)


class BrowserBusy(Exception):
    """The per-user or per-process session cap is reached."""


def _session_path(domain: str) -> str:
    return f"/api/v1/internal/vault/site-sessions/{quote(domain, safe='')}"


def _is_site_host(host: str, domain: str) -> bool:
    return host == domain or host.endswith("." + domain)


def _cookie_ok(cookie: object, domain: str) -> bool:
    if not isinstance(cookie, dict):
        return False
    raw = cookie.get("domain")
    if not isinstance(raw, str):
        return False
    host = canonical_host(raw.strip().lstrip(".").rstrip("."))
    if host is None or _GOOGLE_HOST.search(host):
        return False
    return _is_site_host(host, domain)


def _origin_ok(entry: object, domain: str) -> bool:
    if not isinstance(entry, dict):
        return False
    origin = entry.get("origin")
    if not isinstance(origin, str):
        return False
    try:
        if urlsplit(origin).scheme.lower() != "https":
            return False
    except ValueError:
        return False
    host = canonical_host(origin)
    if host is None or _GOOGLE_HOST.search(host):
        return False
    return _is_site_host(host, domain)


def _filter_state(state: object, domain: str) -> dict[str, Any]:
    """Only this site's cookies and https origins leave the browser for core."""
    state = state if isinstance(state, dict) else {}
    cookies = state.get("cookies")
    origins = state.get("origins")
    return {
        "cookies": [c for c in cookies if _cookie_ok(c, domain)]
        if isinstance(cookies, list)
        else [],
        "origins": [o for o in origins if _origin_ok(o, domain)]
        if isinstance(origins, list)
        else [],
    }


def _empty_state() -> dict[str, Any]:
    return {"cookies": [], "origins": []}


class SiteSession:
    """One site's context. Created by SiteBrowser.open, never by the model."""

    def __init__(
        self, browser: SiteBrowser, *, user_id: str, domain: str, core: Any, context: Any, page: Any
    ):
        self._browser = browser
        self.user_id = user_id
        self.domain = domain
        self._core = core
        self._context = context
        self._page = page
        self.last_used = time.monotonic()
        self.closed = False
        self._closing = False
        self._elements: list[Any] = []
        # The element entries of the latest snapshot, aligned with _elements.
        self._snapshot_elements: list[dict[str, Any]] = []
        # Gateway snapshot generation: a submit must name the latest one.
        self._snapshot_id: str | None = None
        # While the user holds the tab (live view), agent actions are refused.
        self.handover_until: datetime | None = None
        # Ids of forms site_fill_secret filled, so their login submit stays a free click.
        self._login_forms: set[str] = set()
        # What site_type/site_select/site_upload/site_fill_secret put into this page's form.
        self._filled: dict[int, dict[str, str]] = {}
        # Source id behind each uploaded file field, so site_submit can match the model's id.
        self._file_ids: dict[int, str] = {}
        self._filled_url: str | None = None

    @property
    def page(self) -> Any:
        return self._page

    def _touch(self) -> None:
        self.last_used = time.monotonic()

    def in_handover(self, now: datetime) -> bool:
        """True while the user holds the tab. Expiry only ends the lock."""
        until = self.handover_until
        if until is None:
            return False
        if until.tzinfo is None:
            until = until.replace(tzinfo=UTC)
        if now.tzinfo is None:
            now = now.replace(tzinfo=UTC)
        return now < until

    def end_handover(self) -> None:
        """The user tapped done: agent actions may resume."""
        self.handover_until = None

    async def save(self) -> None:
        """Store this site's cookies and https origins. Values are never logged. Where the Bot only
        reads sites, cookies end with the session."""
        self._touch()
        if site_writes_off():
            return
        state = await self._context.storage_state()
        payload = _filter_state(state, self.domain)
        await self._core.call("PUT", _session_path(self.domain), user_id=self.user_id, json=payload)

    async def close(self) -> None:
        """Save, then close the context."""
        if self.closed or self._closing:
            return
        self._closing = True
        try:
            await self.save()
        finally:
            try:
                await self._context.close()
            finally:
                await self._browser._drop(self)
                self.closed = True

    async def _mask_locators(self) -> list[Any]:
        locators: list[Any] = []
        for frame in self._page.frames:
            try:
                locators.extend(frame.locator(selector) for selector in _MASK_SELECTORS)
                await frame.evaluate(_MASK_LABELS)
                locators.append(frame.locator('[data-push-mask="1"]'))
                inputs = frame.locator("input")
                for index in range(await inputs.count()):
                    field = inputs.nth(index)
                    try:
                        props = await field.evaluate(_PROPS)
                    except Exception:
                        continue
                    if _field_ok("otp", props):
                        locators.append(field)
            except Exception:
                continue
        return locators

    async def _page_text(self) -> str:
        text = await self._page.evaluate(_PAGE_TEXT)
        return re.sub(r"\s+", " ", text or "").strip()

    async def snapshot(self) -> dict[str, Any]:
        """The page as the model sees it: url, title, text and the first visible elements.

        Locators are kept by index for site_click and site_fill_secret. An input's value is never
        read: only its label and the field kind are."""
        self._touch()
        url = self._page.url
        if self._filled_url is not None and url != self._filled_url:
            # A new page is a new form: nothing typed on the old one belongs to it.
            self._filled.clear()
        self._filled_url = url
        elements: list[dict[str, Any]] = []
        locators: list[Any] = []
        for frame in self._page.frames:
            try:
                found = frame.locator(_ELEMENT_SELECTOR)
                count = await found.count()
            except Exception:
                continue
            for index in range(count):
                if len(elements) >= _MAX_ELEMENTS:
                    break
                candidate = found.nth(index)
                try:
                    if not await candidate.is_visible():
                        continue
                    tag = await candidate.evaluate(_ELEMENT_TAG)
                    role = (
                        "link"
                        if tag == "a"
                        else "input"
                        if tag in ("input", "textarea", "select")
                        else "button"
                    )
                    label = await candidate.evaluate(_ELEMENT_LABEL)
                    entry: dict[str, Any] = {
                        "i": len(elements),
                        "role": role,
                        "label": re.sub(r"\s+", " ", str(label or "")).strip()[:_MAX_LABEL],
                    }
                    if role == "input":
                        props = await candidate.evaluate(_PROPS)
                        if _field_ok("password", props):
                            entry["field"] = "password"
                        elif _field_ok("username", props):
                            entry["field"] = "username"
                        elif _field_ok("otp", props):
                            entry["field"] = "otp"
                        else:
                            entry["field"] = "other"
                except Exception:
                    continue
                elements.append(entry)
                locators.append(candidate)
            if len(elements) >= _MAX_ELEMENTS:
                break
        self._elements = locators
        self._snapshot_elements = elements
        return {
            "url": self._page.url,
            "title": await self._page.title(),
            "text": (await self._page_text())[:_MAX_TEXT],
            "elements": elements,
        }

    async def form_state(self) -> dict[str, Any]:
        """The form as the approval card sees it: secrets keep presence/length only."""
        self._touch()
        try:
            raw = await self._page.evaluate(_FORM_STATE)
        except Exception:
            return {"url": self._page.url, "fields": []}
        return raw if isinstance(raw, dict) else {"url": self._page.url, "fields": []}

    def element_entry(self, i: int) -> dict[str, Any] | None:
        """The snapshot entry for index `i`, or None when the latest snapshot has none."""
        if 0 <= i < len(self._snapshot_elements):
            return self._snapshot_elements[i]
        return None

    def find_label(self, label: str) -> int | None:
        """The index of the first snapshot element with this exact label."""
        for entry in self._snapshot_elements:
            if entry.get("label") == label:
                return int(entry["i"])
        return None

    async def fill_label(self, label: str, value: str) -> dict[str, Any]:
        """Fill one non-secret field by its snapshot label. The model never picks the element."""
        index = self.find_label(label)
        if index is None:
            return {"ok": False, "reason": "bad_element"}
        entry = self.element_entry(index) or {}
        if entry.get("role") != "input":
            return {"ok": False, "reason": "bad_element"}
        if entry.get("field") in ("password", "otp"):
            return {"ok": False, "reason": "secret_field"}
        locator = self.element(index)
        if locator is None:
            return {"ok": False, "reason": "bad_element"}
        try:
            props = await locator.evaluate(_PROPS)
            info = await locator.evaluate(_FIELD_INFO)
        except Exception:
            return {"ok": False, "reason": "bad_element"}
        if not isinstance(props, dict) or not isinstance(info, dict):
            return {"ok": False, "reason": "bad_element"}
        if _field_ok("password", props) or _field_ok("otp", props):
            return {"ok": False, "reason": "secret_field"}
        tag = str(info.get("tag") or "")
        kind = str(info.get("type") or "")
        try:
            if tag == "select":
                try:
                    await locator.select_option(label=value, timeout=2000)
                except Exception:
                    await locator.select_option(value=value, timeout=5000)
                chosen = value
                field_kind = "select"
            elif tag == "input" and kind in ("checkbox", "radio"):
                if value == "true":
                    await locator.check(timeout=5000)
                elif value == "false":
                    await locator.uncheck(timeout=5000)
                else:
                    return {"ok": False, "reason": "bad_element"}
                chosen = _CHECKED_LABEL if value == "true" else _UNCHECKED_LABEL
                field_kind = "select"
            elif tag == "input" and kind == "date":
                if re.fullmatch(r"\d{4}-\d{2}-\d{2}", value) is None:
                    return {"ok": False, "reason": "bad_element"}
                await locator.fill(value, timeout=5000)
                chosen = value
                field_kind = "text"
            elif tag in ("input", "textarea") and kind not in _TYPE_REFUSED:
                await locator.fill(value, timeout=5000)
                chosen = value
                field_kind = "text"
            else:
                return {"ok": False, "reason": "bad_element"}
        except Exception:
            return {"ok": False, "reason": "bad_element"}
        self._filled[index] = {"label": label, "value": chosen, "kind": field_kind}
        return {"ok": True, "i": index}

    def element(self, i: int) -> Any | None:
        """The locator snapshot stored for index `i`, or None when there is none."""
        if 0 <= i < len(self._elements):
            return self._elements[i]
        return None

    async def screenshot_for_ai(self) -> tuple[bytes, str]:
        """JPEG with every secret field masked, plus the page text without input values."""
        self._touch()
        jpeg = await self._page.screenshot(type="jpeg", mask=await self._mask_locators())
        return jpeg, await self._page_text()

    async def _has_credential_field(self) -> bool:
        """A field fill_secret can fill, so this is not a hand-over: the saved login works."""
        inputs = self._page.locator("input")
        for index in range(await inputs.count()):
            try:
                props = await inputs.nth(index).evaluate(_PROPS)
            except Exception:
                continue
            if any(_field_ok(kind, props) for kind in ("password", "username", "otp")):
                return True
        return False

    async def blocker(self) -> str | None:
        """Stop and hand over: a captcha or an extra-auth step this session cannot fill."""
        self._touch()
        for frame in self._page.frames:
            try:
                srcs = await frame.evaluate(_IFRAME_SRCS)
            except Exception:
                continue
            for src in srcs:
                low = str(src).lower()
                if any(mark in low for mark in _CAPTCHA_FRAMES):
                    return "captcha"
        text = await self._page_text()
        low = text.lower()
        if any(word in low for word in _CAPTCHA_TEXT):
            return "captcha"
        host = canonical_host(self._page.url)
        if host is not None and _GOOGLE_HOST.search(host):
            return "extra_auth"
        if (
            any(word in text for word in _EXTRA_AUTH_TEXT)
            and not await self._has_credential_field()
        ):
            return "extra_auth"
        return None

    def on_site(self) -> bool:
        """The top page is https on the site domain or one of its subdomains."""
        self._touch()
        host = _url_host(self._page.url)
        return host is not None and _is_site_host(host, self.domain)


class SiteBrowser:
    """One lazily launched Chromium for the process, and the open sessions on it.

    Instantiate once per process and share it."""

    def __init__(self, *, idle_ttl: float = _IDLE_TTL, max_sessions: int = _MAX_SESSIONS):
        self._idle_ttl = idle_ttl
        self._max_sessions = max_sessions
        self._sessions: dict[str, SiteSession] = {}
        self._reserved: set[str] = set()
        self._browser: Any = None
        self._playwright: Any = None
        self._lock = asyncio.Lock()
        self._launch_lock = asyncio.Lock()
        self._reaper: asyncio.Task[None] | None = None

    async def _ensure_browser(self) -> Any:
        async with self._launch_lock:
            if self._browser is not None:
                return self._browser
            from playwright.async_api import async_playwright

            self._playwright = await async_playwright().start()
            try:
                self._browser = await self._playwright.chromium.launch(headless=True)
            except BaseException:
                await self._playwright.stop()
                self._playwright = None
                raise
            return self._browser

    async def _new_context(self, storage: dict[str, Any]) -> Any:
        browser = await self._ensure_browser()
        return await browser.new_context(storage_state=storage)

    async def _load(self, user_id: str, domain: str, core: Any) -> dict[str, Any]:
        if site_writes_off():
            return _empty_state()
        try:
            stored = await core.call("GET", _session_path(domain), user_id=user_id)
        except CoreError as err:
            if err.status == 404:
                return _empty_state()
            raise
        return _filter_state(stored, domain)

    async def open(self, user_id: str, domain: str, core: Any) -> SiteSession:
        """Open the site in a fresh context with the user's stored cookies."""
        host = canonical_host(domain)
        if host is None:
            raise ValueError("invalid site domain")
        if _GOOGLE_HOST.search(host):
            raise ValueError("a Google site is never opened")
        async with self._lock:
            if user_id in self._sessions or user_id in self._reserved:
                raise BrowserBusy("this user already has an open site session")
            if len(self._sessions) + len(self._reserved) >= self._max_sessions:
                raise BrowserBusy("too many open site sessions")
            self._reserved.add(user_id)
        try:
            storage = await self._load(user_id, host, core)
            context = await self._new_context(storage)
            try:
                page = await context.new_page()
                await page.goto(
                    f"https://{host}/", wait_until="domcontentloaded", timeout=_GOTO_TIMEOUT_MS
                )
            except BaseException:
                await context.close()
                raise
            session = SiteSession(
                self, user_id=user_id, domain=host, core=core, context=context, page=page
            )
        except BaseException:
            async with self._lock:
                self._reserved.discard(user_id)
            raise
        async with self._lock:
            self._sessions[user_id] = session
            self._reserved.discard(user_id)
        self._ensure_reaper()
        return session

    async def _drop(self, session: SiteSession) -> None:
        async with self._lock:
            if self._sessions.get(session.user_id) is session:
                del self._sessions[session.user_id]

    def session_of(self, user_id: str) -> SiteSession | None:
        """The user's open session, if any."""
        session = self._sessions.get(user_id)
        return session if session is not None and not session.closed else None

    def _ensure_reaper(self) -> None:
        if self._reaper is None or self._reaper.done():
            self._reaper = spawn(self._reap(), name="site_session.reap")

    def _reap_interval(self) -> float:
        return max(0.05, min(self._idle_ttl / 2, 60.0))

    async def _reap(self) -> None:
        while True:
            await asyncio.sleep(self._reap_interval())
            try:
                now = time.monotonic()
                async with self._lock:
                    idle = [
                        s for s in self._sessions.values() if now - s.last_used >= self._idle_ttl
                    ]
                for session in idle:
                    try:
                        await session.close()
                    except Exception:
                        _log.warning("idle site session close failed")
            except asyncio.CancelledError:
                raise
            except Exception:
                _log.warning("site session reaper iteration failed")

    async def close(self) -> None:
        """Close every session (saving each) and the process browser."""
        if self._reaper is not None:
            self._reaper.cancel()
            with contextlib.suppress(asyncio.CancelledError):  # cancelled just above
                await self._reaper
            self._reaper = None
        async with self._lock:
            sessions = list(self._sessions.values())
        for session in sessions:
            try:
                await session.close()
            except Exception:
                _log.warning("site session close failed")
        async with self._lock:
            self._sessions.clear()
        if self._browser is not None:
            await self._browser.close()
            self._browser = None
        if self._playwright is not None:
            await self._playwright.stop()
            self._playwright = None
