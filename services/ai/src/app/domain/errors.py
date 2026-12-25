from __future__ import annotations
VALIDATION = "VALIDATION_ERROR"
UNAUTHENTICATED = "UNAUTHENTICATED"
TOKEN_EXPIRED = "TOKEN_EXPIRED"
FEATURE_DISABLED = "FEATURE_DISABLED"
PLAN_REQUIRED = "PLAN_REQUIRED"
INSUFFICIENT_SCOPE = "INSUFFICIENT_SCOPE"
NOT_FOUND = "NOT_FOUND"
REVISION_CONFLICT = "REVISION_CONFLICT"
INVALID_TRANSITION = "INVALID_TRANSITION"
APPROVAL_REQUIRED = "APPROVAL_REQUIRED"
APPROVAL_STALE = "APPROVAL_STALE"
UNSUPPORTED_CLAIM = "UNSUPPORTED_CLAIM"
INTEGRATION_REQUIRED = "INTEGRATION_REQUIRED"
IDEMPOTENCY_CONFLICT = "IDEMPOTENCY_CONFLICT"
PAYLOAD_TOO_LARGE = "PAYLOAD_TOO_LARGE"
VERIFICATION_FAILED = "VERIFICATION_FAILED"
DOCUMENT_NOT_FINALIZED = "DOCUMENT_NOT_FINALIZED"
UNREADABLE_SOURCE = "UNREADABLE_SOURCE"
RATE_LIMITED = "RATE_LIMITED"
CREDIT_EXHAUSTED = "CREDIT_EXHAUSTED"
INSUFFICIENT_CREDITS = "INSUFFICIENT_CREDITS"
PROVIDER_ERROR = "PROVIDER_ERROR"
TURN_INTERRUPTED = "TURN_INTERRUPTED"
NOT_CONFIGURED = "NOT_CONFIGURED"
TEMPORARILY_UNAVAILABLE = "TEMPORARILY_UNAVAILABLE"
INTERNAL = "INTERNAL"

# The reply a failed turn leaves when it streamed nothing of its own.
FAILED_REPLY = "답을 만들지 못했어요. 잠시 뒤에 한 번 더 보내 주세요."
# The provider's account has no money left. It is not the user's balance, so it is not called that.
UNAVAILABLE_REPLY = "지금은 답을 만들 수 없어요. 잠시 뒤 다시 해 주세요."
NOT_CHARGED = " 크레딧은 차감되지 않았어요."
# Added after the part of an answer the provider cut off.
CUT_REPLY = "답이 중간에 끊겼어요. 한 번 더 보내 주세요."
# Before the first text of a run that follows one whose half answer the person already read.
RESTART_REPLY = "답이 끊겨서 처음부터 다시 쓸게요."
EMPTY_REPLY = "EMPTY_REPLY"


class DomainError(Exception):
    def __init__(self, status: int, code: str, message: str, details: dict | None = None):
        super().__init__(f"{code}: {message}")
        self.status = status
        self.code = code
        self.message = message
        self.details = details


def validation(msg: str) -> DomainError:
    return DomainError(400, VALIDATION, msg)


def validation_field(field: str, msg: str) -> DomainError:
    return DomainError(400, VALIDATION, msg, {"field": field})


def unprocessable_field(field: str, msg: str) -> DomainError:
    return DomainError(422, VALIDATION, msg, {"field": field})


def unauthenticated(msg: str) -> DomainError:
    return DomainError(401, UNAUTHENTICATED, msg)


def token_expired() -> DomainError:
    return DomainError(401, TOKEN_EXPIRED, "access token expired")


def feature_disabled(msg: str) -> DomainError:
    return DomainError(403, FEATURE_DISABLED, msg)


def plan_required(msg: str) -> DomainError:
    return DomainError(403, PLAN_REQUIRED, msg)


def not_found() -> DomainError:
    return DomainError(404, NOT_FOUND, "resource not found")


def revision_conflict(current: int) -> DomainError:
    return DomainError(409, REVISION_CONFLICT, "resource was modified", {"currentRevision": current})


def invalid_transition(msg: str) -> DomainError:
    return DomainError(409, INVALID_TRANSITION, msg)


def approval_required(msg: str) -> DomainError:
    return DomainError(409, APPROVAL_REQUIRED, msg)


def approval_stale(msg: str) -> DomainError:
    return DomainError(409, APPROVAL_STALE, msg)


def unsupported_claim(msg: str) -> DomainError:
    return DomainError(409, UNSUPPORTED_CLAIM, msg)


def integration_required(msg: str) -> DomainError:
    return DomainError(409, INTEGRATION_REQUIRED, msg)


def document_not_finalized(msg: str) -> DomainError:
    return DomainError(422, DOCUMENT_NOT_FINALIZED, msg)


def unreadable_source() -> DomainError:
    return DomainError(422, UNREADABLE_SOURCE, "the source has no readable text",
                       {"field": "sourceId", "textQuality": "UNREADABLE"})


def provider_error(msg: str) -> DomainError:
    return DomainError(502, PROVIDER_ERROR, msg)


def not_configured(msg: str) -> DomainError:
    return DomainError(503, NOT_CONFIGURED, msg)


def missing_provider_key(err: BaseException) -> bool:
    text = str(err)
    return "Missing credentials" in text and "`api_key`" in text


def internal() -> DomainError:
    return DomainError(500, INTERNAL, "internal error")


def map_revision_err(err: Exception) -> Exception:
    from app.db import ConflictError, NotFoundError
    if isinstance(err, NotFoundError):
        return not_found()
    if isinstance(err, ConflictError):
        return revision_conflict(err.current)
    return err
