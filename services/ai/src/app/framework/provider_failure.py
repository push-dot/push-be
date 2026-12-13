from __future__ import annotations

import logging
import re

from app.domain.errors import DomainError, provider_error

log = logging.getLogger(__name__)

# Safe client-facing categories; the app and smoke tests branch on details.cause.
AUTH, CREDIT, NOT_FOUND, RATE_LIMIT, UPSTREAM = "auth", "credit", "not_found", "rate_limit", "upstream"

_CREDIT_HINTS = ("can only afford", "insufficient credit", "insufficient credits", "requires more credits")


class ProviderHttpError(Exception):
    """HTTP status from an OpenAI-compatible provider (OpenRouter), without response bodies in Sentry."""

    def __init__(self, status_code: int, message: str = ""):
        self.status_code = status_code
        super().__init__(message or f"provider status {status_code}")

_BY_STATUS = {401: AUTH, 403: AUTH, 402: CREDIT, 404: NOT_FOUND, 429: RATE_LIMIT}
_SAFE_CODE = re.compile(r"[\w.\-]{1,64}")


def _status_of(err: BaseException) -> int | None:
    status = getattr(err, "status_code", None)
    if status is None:
        status = getattr(getattr(err, "response", None), "status_code", None)
    if isinstance(status, int):
        return status
    text = str(err).lower()
    if "402" in text or any(hint in text for hint in _CREDIT_HINTS):
        return 402
    return None


def _body_error(err: BaseException) -> dict:
    body = getattr(err, "body", None)
    inner = body.get("error") if isinstance(body, dict) else None
    return inner if isinstance(inner, dict) else {}


def _safe_code(err: BaseException):
    """Provider error code as a short token only; free text can carry user input or secrets."""
    code = _body_error(err).get("code")
    if isinstance(code, int) and not isinstance(code, bool):
        return code
    return code if isinstance(code, str) and _SAFE_CODE.fullmatch(code) else None


def _moderated(err: BaseException) -> bool:
    metadata = _body_error(err).get("metadata")
    return isinstance(metadata, dict) and ("reasons" in metadata or "flagged_input" in metadata)


def category_of(err: BaseException) -> str:
    status = _status_of(err)
    # A moderation refusal is 403 too, but it is about the input, not the key.
    if status == 403 and _moderated(err):
        return UPSTREAM
    return _BY_STATUS.get(status, UPSTREAM)


def provider_failure(err: BaseException, provider: str, model: str,
                     msg: str = "AI provider request failed") -> DomainError:
    """Log the cause in structured form and return a 502 whose details name a safe category."""
    status = _status_of(err)
    category = category_of(err)
    user_msg = "AI provider credits are insufficient for this request" if category == CREDIT else msg
    log.warning(
        "provider call failed",
        extra={"provider": provider, "model": model, "providerStatus": status, "cause": category,
               "providerCode": _safe_code(err), "errorType": type(err).__name__})
    error = provider_error(user_msg)
    error.details = {"cause": category, "providerStatus": status,
                     "provider": provider, "model": model}
    return error


def provider_error_should_not_retry(err: BaseException) -> bool:
    """Provider auth, credit and model errors fail the job once; queue backoff wastes money."""
    if isinstance(err, DomainError):
        cause = (err.details or {}).get("cause")
        return cause in {AUTH, CREDIT, NOT_FOUND}
    status = _status_of(err)
    if status in {401, 402, 403, 404}:
        return True
    text = str(err).lower()
    return any(hint in text for hint in _CREDIT_HINTS)
