from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any, cast
from uuid import NAMESPACE_URL, UUID, uuid5

from pydantic import ValidationError

from app.api import schemas as s
from app.api.deps import ai_options
from app.domain.errors import DomainError
from app.jsonutil import to_jsonable
from app.queue.job_report import report_job
from app.queue.worker import JobFailed

if TYPE_CHECKING:
    from app.domain import entities as ent
    from app.domain.services.document import DocumentService
    from app.queue.worker import JobContext

logger = logging.getLogger(__name__)


def make_document(documents: DocumentService) -> Callable[[JobContext], Awaitable[Any]]:
    async def document(ctx: JobContext) -> Any:
        payload = ctx.job["payload"]
        try:
            req = s.GenerateDocReq.model_validate(payload.get("body") or {})
            op = await documents.generate(
                UUID(str(ctx.job["user_id"])), UUID(payload["documentId"]),
                req.expected_revision, req.evidence_ids, req.analysis_id,
                ai_options(req.ai), req.language,
                # The job id names the operation, so a run after a stop finds what the first one saved.
                operation_id=uuid5(NAMESPACE_URL, f"document-generate:{ctx.job['id']}"))
        except ValidationError as err:
            raise JobFailed({"code": "VALIDATION_ERROR", "message": str(err.errors()[0]["msg"])}) from err
        except DomainError as err:
            report_job(logger, ctx.job, err)
            raise JobFailed({"code": err.code, "message": err.message, "details": err.details}) from err
        return to_jsonable({"operationId": op.id, **cast("ent.OperationResult", op.result).value})
    return document
