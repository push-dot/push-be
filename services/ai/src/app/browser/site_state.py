"""Which cookies and origins belong to a site, and where core keeps them."""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import quote, urlsplit

from app.harness.personal.fill_secret import canonical_host

_GOOGLE_HOST = re.compile(r"(^|\.)google\.[a-z.]+$")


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
