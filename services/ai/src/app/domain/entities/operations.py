from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any
from uuid import UUID

from pydantic import Field, computed_field

from app.domain.entities.base import Model

DEFAULT_APPROVAL_TTL = timedelta(hours=24)

EVENT_APPROVAL = "APPROVAL"


APPROVAL_KINDS = {"EVIDENCE_USE", "DOCUMENT_FINALIZE", "APPLICATION_SUBMIT", "CLI_EXECUTE", "PROJECT_RUN"}
APPROVAL_EVIDENCE_USE = "EVIDENCE_USE"
APPROVAL_DOCUMENT_FINALIZE = "DOCUMENT_FINALIZE"
APPROVAL_APPLICATION_SUBMIT = "APPLICATION_SUBMIT"
APPROVAL_CLI_EXECUTE = "CLI_EXECUTE"
APPROVAL_PROJECT_RUN = "PROJECT_RUN"
APPROVAL_PENDING = "PENDING"
APPROVAL_APPROVED = "APPROVED"
APPROVAL_DENIED = "DENIED"
APPROVAL_EXPIRED = "EXPIRED"
APPROVAL_CONSUMED = "CONSUMED"


def valid_approval_kind(k: str) -> bool:
    return k in APPROVAL_KINDS


def one_shot_approval(k: str) -> bool:
    return k != APPROVAL_EVIDENCE_USE


class Approval(Model):
    id: UUID
    user_id: UUID = Field(exclude=True)
    revision: int = 1
    kind: str
    application_id: UUID | None = None
    target_id: UUID
    target_revision: int | None = None
    payload_hash: str
    status: str = "PENDING"
    expires_at: datetime | None = None
    decided_at: datetime | None = None
    consumed_at: datetime | None = None
    created_at: datetime
    updated_at: datetime

    def expired(self, now: datetime) -> bool:
        return self.expires_at is not None and now > self.expires_at


OP_EVIDENCE_IMPORT = "EVIDENCE_IMPORT"
OP_BROWSER_HANDOVER = "BROWSER_HANDOVER"
OP_JOB_ANALYSIS = "JOB_ANALYSIS"
OP_DOCUMENT_GENERATE = "DOCUMENT_GENERATE"
OP_DOCUMENT_REVISE = "DOCUMENT_REVISE"
OP_PROJECT_BLUEPRINTS = "PROJECT_BLUEPRINTS"
OP_PROJECT_VERIFY = "PROJECT_VERIFY"
OP_INTERVIEW_PREPARE = "INTERVIEW_PREPARE"
OP_RESUME_WORKFLOW = "RESUME_WORKFLOW"
OP_AI_GENERATE = "AI_GENERATE"
OP_CHAT_MESSAGE = "CHAT_MESSAGE"
OP_GOOGLE_SYNC = "GOOGLE_SYNC"
OP_APPLICATION_SUBMIT = "APPLICATION_SUBMIT"
OP_QUEUED = "QUEUED"
OP_RUNNING = "RUNNING"
OP_NEEDS_INPUT = "NEEDS_INPUT"
OP_SUCCEEDED = "SUCCEEDED"
OP_FAILED = "FAILED"
OP_CANCELLED = "CANCELLED"
TERMINAL_OP_STATUSES = {OP_SUCCEEDED, OP_FAILED, OP_CANCELLED}

HANDOVER_MINUTES = 10


def terminal_operation_status(s: str) -> bool:
    return s in TERMINAL_OP_STATUSES


class InputField(Model):
    name: str
    label: str
    type: str


class InputRequest(Model):
    code: str
    message: str
    fields: list[InputField]


class OperationError(Model):
    code: str
    message: str
    retryable: bool


class OperationResult(Model):
    kind: str
    value: Any


class Operation(Model):
    id: UUID
    user_id: UUID = Field(exclude=True)
    type: str
    application_id: UUID | None = None
    status: str
    progress: int | None = None
    result: OperationResult | None = None
    error: OperationError | None = None
    input_request: InputRequest | None = None
    pending_payload: Any = Field(default=None, exclude=True)
    created_at: datetime
    updated_at: datetime

    @computed_field  # type: ignore[prop-decorator]  # mypy cannot read a decorator over property
    @property
    def outcome(self) -> str | None:
        return {
            OP_SUCCEEDED: "succeeded",
            OP_NEEDS_INPUT: "interrupted",
            OP_CANCELLED: "cancelled",
            OP_FAILED: "failed",
        }.get(self.status)

    @computed_field  # type: ignore[prop-decorator]  # mypy cannot read a decorator over property
    @property
    def ended_at(self) -> datetime | None:
        return self.updated_at if self.outcome is not None else None
