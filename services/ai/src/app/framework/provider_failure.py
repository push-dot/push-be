from __future__ import annotations

import logging
import re

from app.domain.errors import DomainError, provider_error

log = logging.getLogger(__name__)

# Safe client-facing categories; the app and smoke tests branch on details.cause.
AUTH, CREDIT, NOT_FOUND, RATE_LIMIT, UPSTREAM = "auth", "credit", "not_found", "rate_limit", "upstream"

_BY_STATUS = {401: AUTH, 403: AUTH, 402: CREDIT, 404: NOT_FOUND, 429: RATE_LIMIT}
_SECRET = re.compile(
    r"(?i)(bearer\s+\S+|sk-[\w-]{6,}|(?:api[_-]?key|token|authorization|secret|password)\S*\s*[:=]\s*\S+)")
_MAX_SUMMARY = 300


def _status_of(err: BaseException) -> int | None:
    status = getattr(err, "status_code", None)
    if status is None:
        status = getattr(getattr(err, "response", None), "status_code", None)
    return status if isinstance(status, int) else None


def _body_error(err: BaseException) -> dict:
    body = getattr(err, "body", None)
    inner = body.get("error") if isinstance(body, dict) else None
    return inner if isinstance(inner, dict) else {}


def _summary(err: BaseException) -> str:
    # Only the provider's error message, never the request: str(err) may echo headers or payload.
    message = _body_error(err).get("message")
    text = message if isinstance(message, str) else type(err).__name__
    return _SECRET.sub("[redacted]", text)[:_MAX_SUMMARY]


def category_of(err: BaseException) -> str:
    return _BY_STATUS.get(_status_of(err), UPSTREAM)


def provider_failure(err: BaseException, provider: str, model: str,
                     msg: str = "AI provider request failed") -> DomainError:
    """Log the cause in structured form and return a 502 whose details name a safe category."""
    status = _status_of(err)
    category = category_of(err)
    code = _body_error(err).get("code")
    log.warning(
        "provider call failed",
        extra={"provider": provider, "model": model, "providerStatus": status, "cause": category,
               "providerCode": code if isinstance(code, (str, int)) else None,
               "errorType": type(err).__name__, "providerMessage": _summary(err)})
    error = provider_error(msg)
    error.details = {"cause": category, "providerStatus": status,
                     "provider": provider, "model": model}
    return error
