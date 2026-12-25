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

import re
import time
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from app.browser.page_scripts import (
    _CAPTCHA_FRAMES,
    _CAPTCHA_TEXT,
    _CHECKED_LABEL,
    _ELEMENT_LABEL,
    _ELEMENT_SELECTOR,
    _ELEMENT_TAG,
    _EXTRA_AUTH_TEXT,
    _FIELD_INFO,
    _FORM_STATE,
    _IFRAME_SRCS,
    _MASK_LABELS,
    _MASK_SELECTORS,
    _MAX_ELEMENTS,
    _MAX_LABEL,
    _MAX_TEXT,
    _PAGE_TEXT,
    _TYPE_REFUSED,
    _UNCHECKED_LABEL,
)
from app.browser.site_state import _GOOGLE_HOST, _filter_state, _is_site_host, _session_path
from app.config import site_writes_off
from app.harness.personal.fill_secret import _PROPS, _field_ok, _url_host, canonical_host

if TYPE_CHECKING:
    from app.browser.site_browser import SiteBrowser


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
