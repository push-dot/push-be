"""fill_login_code: use the verification mail a Google-method site just sent.

Core reads the user's own Gmail and returns one code or one same-site link. This module puts the
code straight into the page's field, or opens the link, and returns {filled, reason} only: the
value is never logged, returned or kept. The page must be https on the site's domain before the
fetch and again after it, and a link is opened only when its host is the site's.
"""

from __future__ import annotations

from urllib.parse import quote, urlsplit

from app.harness.core_client import CoreError
from app.harness.personal.fill_secret import canonical_host

_PATH = "/api/v1/internal/vault/sites/{}/verification-code"


def _result(filled: bool, reason: str) -> dict:
    return {"filled": filled, "reason": reason}


def _https_host(url: str | None) -> str | None:
    """The host of an https URL. Anything else (http, about:blank, data:) has no trusted host."""
    try:
        if urlsplit((url or "").strip()).scheme.lower() != "https":
            return None
    except ValueError:
        return None
    return canonical_host(url)


def _host_matches(host: str | None, domain: str) -> bool:
    return bool(host) and (host == domain or host.endswith("." + domain))


async def fill_login_code(
    page,
    target,
    *,
    site_domain: str,
    since,
    core,
    user_id: str,
) -> dict:
    """Fill `target` with the site's emailed code, or open its link. Returns {filled, reason}."""
    domain = canonical_host(site_domain)
    if domain is None:
        return _result(False, "bad_site_domain")
    if not _host_matches(_https_host(page.url), domain):
        return _result(False, "domain_mismatch")
    since_text = since if isinstance(since, str) else since.isoformat()
    path = _PATH.format(quote(domain, safe=""))
    try:
        answer = await core.call("POST", path, user_id=user_id, json={"since": since_text})
    except CoreError as err:
        return _result(False, f"code_{err.code.lower() or err.status}")
    except Exception:
        return _result(False, "fetch_failed")
    code = answer.get("code") if isinstance(answer, dict) else None
    link = answer.get("link") if isinstance(answer, dict) else None
    code = code if isinstance(code, str) and code else None
    link = link if isinstance(link, str) and link else None
    try:
        if code is None and link is None:
            return _result(False, "no_verification_mail")
        # A redirect or a script may have moved the page while the code was fetched.
        if not _host_matches(_https_host(page.url), domain):
            return _result(False, "domain_changed")
        if code is not None:
            try:
                await target.fill(code)
            except Exception:
                # Playwright's message can quote what was typed: nothing of it is kept.
                return _result(False, "fill_failed")
            return _result(True, "ok")
        if not _host_matches(_https_host(link), domain):
            return _result(False, "link_mismatch")
        try:
            await page.goto(link)
        except Exception:
            return _result(False, "goto_failed")
        return _result(True, "ok")
    finally:
        code = ""
        link = ""
        answer = {}
