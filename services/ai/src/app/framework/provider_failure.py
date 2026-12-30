from __future__ import annotations

import logging
import re
from typing import Any, cast

from app.domain.errors import DomainError, provider_error
from app.framework.error_log import failure_level

log = logging.getLogger(__name__)

# Safe client-facing categories; the app and smoke tests branch on details.cause.
AUTH, CREDIT, NOT_FOUND, RATE_LIMIT, UPSTREAM = "auth", "credit", "not_found", "rate_limit", "upstream"
CONTEXT_OVERFLOW = "context_overflow"
PROVIDER_CAUSES = frozenset({AUTH, CREDIT, NOT_FOUND, RATE_LIMIT, UPSTREAM, CONTEXT_OVERFLOW})

_CREDIT_HINTS = ("can only afford", "insufficient credit", "insufficient credits", "requires more credits")
_OVERFLOW_HINTS = (
    "context length",
    "context_length",
    "maximum context",
    "context window",
    "too many tokens",
    "reduce the length",
    "prompt is too long",
    "input is too long",
    "requested about",
)


class ProviderHttpError(Exception):
    """HTTP status from an OpenAI-compatible provider (OpenRouter), without response bodies in Sentry."""

    def __init__(self, status_code: int, message: str = "", request_id: str | None = None):
        self.status_code = status_code
        self.request_id = request_id
        super().__init__(message or f"provider status {status_code}")

_BY_STATUS = {401: AUTH, 403: AUTH, 402: CREDIT, 404: NOT_FOUND, 429: RATE_LIMIT}
_SAFE_CODE = re.compile(r"[\w.\-]{1,64}")
_REQUEST_ID_HEADERS = ("x-request-id", "x-openrouter-request-id", "request-id", "x-amzn-requestid")
_SAFE_REQUEST_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")


def _safe_request_id(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value if _SAFE_REQUEST_ID.fullmatch(value) else None


def provider_request_id(err: BaseException) -> str | None:
    """The provider's request id, when the SDK or HTTP response exposes one."""
    found = _safe_request_id(getattr(err, "request_id", None))
    if found:
        return found
    response = getattr(err, "response", None)
    headers = getattr(response, "headers", None)
    if headers is not None:
        for name in _REQUEST_ID_HEADERS:
            found = _safe_request_id(headers.get(name))
            if found:
                return found
    body = getattr(err, "body", None)
    if isinstance(body, dict):
        return _safe_request_id(body.get("request_id"))
    return None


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


def _body_error(err: BaseException) -> dict[str, Any]:
    """The provider's error object. The OpenAI SDK stores the inner one; other clients store the wrapper."""
    body = getattr(err, "body", None)
    if not isinstance(body, dict):
        return {}
    inner = body.get("error")
    return inner if isinstance(inner, dict) else body


def is_busy(err: BaseException) -> bool:
    """429, or a 402 from the provider's in-flight budget: transient, not an empty balance."""
    status = _status_of(err)
    if status == 429:
        return True
    if status != 402:
        return False
    metadata = _body_error(err).get("metadata")
    return isinstance(metadata, dict) and metadata.get("limit_source") == "openrouter_in_flight_budget"


def _safe_code(err: BaseException) -> int | str | None:
    """Provider error code as a short token only; free text can carry user input or secrets."""
    code = _body_error(err).get("code")
    if isinstance(code, int) and not isinstance(code, bool):
        return code
    return code if isinstance(code, str) and _SAFE_CODE.fullmatch(code) else None


def _moderated(err: BaseException) -> bool:
    metadata = _body_error(err).get("metadata")
    return isinstance(metadata, dict) and ("reasons" in metadata or "flagged_input" in metadata)


def _overflow(err: BaseException) -> bool:
    code = _body_error(err).get("code")
    if isinstance(code, str) and code in {
        "context_length_exceeded",
        "context_overflow",
    }:
        return True
    text = str(err).lower()
    return any(hint in text for hint in _OVERFLOW_HINTS)


def category_of(err: BaseException) -> str:
    if _overflow(err):
        return CONTEXT_OVERFLOW
    if is_busy(err):
        return RATE_LIMIT
    status = _status_of(err)
    # A moderation refusal is 403 too, but it is about the input, not the key.
    if status == 403 and _moderated(err):
        return UPSTREAM
    return _BY_STATUS.get(cast("int", status), UPSTREAM)


def is_context_overflow(err: BaseException) -> bool:
    """A provider rejected the request because the input is too long."""
    if isinstance(err, DomainError):
        return (err.details or {}).get("cause") == CONTEXT_OVERFLOW
    return category_of(err) == CONTEXT_OVERFLOW


def provider_failure(err: BaseException, provider: str, model: str,
                     msg: str = "AI provider request failed") -> DomainError:
    """Log the cause in structured form and return a 502 whose details name a safe category."""
    status = _status_of(err)
    category = category_of(err)
    user_msg = "AI provider credits are insufficient for this request" if category == CREDIT else msg
    log.log(
        failure_level(err, status), "provider call failed",
        extra={"provider": provider, "model": model, "providerStatus": status, "cause": category,
               "providerCode": _safe_code(err), "errorType": type(err).__name__})
    error = provider_error(user_msg)
    error.details = {"cause": category, "providerStatus": status,
                     "provider": provider, "model": model}
    return error


def provider_error_should_not_retry(err: BaseException) -> bool:
    """Provider auth, credit and model errors fail the job once; queue backoff wastes money.

    A busy provider is transient. Its text can mention credits, and that must not stop the retry.
    """
    if is_busy(err):
        return False
    if isinstance(err, DomainError):
        cause = (err.details or {}).get("cause")
        return cause in {AUTH, CREDIT, NOT_FOUND, CONTEXT_OVERFLOW}
    status = _status_of(err)
    if status in {401, 402, 403, 404}:
        return True
    text = str(err).lower()
    return any(hint in text for hint in _CREDIT_HINTS)
