from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

from app.clock import utcnow
from app.db import DB, NotFoundError
from app.domain import entities as ent
from app.domain.errors import internal, invalid_transition, not_found, validation_field
from app.domain.services.evidence import request_ingest
from app.infrastructure.store_ai import AiUsageStore
from app.infrastructure.store_operations import OperationStore

if TYPE_CHECKING:
    from app.domain.services.evidence import EvidenceService

logger = logging.getLogger(__name__)


async def _end_browser_handover(user_id: UUID) -> None:
    """Best effort: the operation is already finished, and the lock expires on its own."""
    try:
        from app.browser.worker_client import gateway_for
        from app.harness.personal.site_page import BROWSER
        gateway = gateway_for(BROWSER)
        end = getattr(gateway, "end_handover", None)
        if callable(end):
            await end(SimpleNamespace(user_id=str(user_id)))
    except Exception:
        logger.warning("failed to end remote browser handover for %s", user_id)
    try:
        from app.harness.personal.site_page import BROWSER
        session = BROWSER.session_of(str(user_id))
        if session is not None:
            session.end_handover()
    except Exception:
        logger.warning("failed to end local browser handover for %s", user_id)


class OperationService:
    def __init__(self, db: DB, evidence_svc: EvidenceService, end_handover: Callable[[UUID], Awaitable[None]] | None = None):
        self.db = db
        self.ops = OperationStore(db)
        self.locks = AiUsageStore(db)
        self.evidence = evidence_svc
        self._end_handover = end_handover if end_handover is not None else _end_browser_handover

    async def get(self, user_id: UUID, id_: UUID) -> ent.Operation:
        try:
            return await self.ops.get(user_id, id_)
        except NotFoundError:
            raise not_found() from None
        except Exception as err:
            raise internal() from err

    async def submit_input(self, user_id: UUID, id_: UUID, fields: dict[str, Any],
                           source_id: UUID | None) -> ent.Operation:
        out = None
        created = None

        async def work() -> None:
            nonlocal out, created
            # Parallel submits (or a cancel) would otherwise both see NEEDS_INPUT and race.
            await self.locks.lock_user(user_id)
            try:
                op = await self.ops.get(user_id, id_)
            except NotFoundError:
                raise not_found() from None
            if ent.terminal_operation_status(op.status):
                raise invalid_transition("operation already finished")
            if op.status != ent.OP_NEEDS_INPUT or op.input_request is None:
                raise invalid_transition("operation does not await input")
            if op.type == ent.OP_EVIDENCE_IMPORT:
                created = await self.evidence.complete_import_input(op, fields)
            elif op.type == ent.OP_BROWSER_HANDOVER:
                if fields.get("done") is not True:
                    raise validation_field("fields.done", "must be true")
                op.status = ent.OP_SUCCEEDED
                op.input_request = None
            else:
                raise invalid_transition("operation does not accept input")
            if op.status != ent.OP_NEEDS_INPUT:
                op.input_request = None
                if not ent.terminal_operation_status(op.status):
                    op.status = ent.OP_QUEUED
            op.updated_at = utcnow()
            await self.ops.update(op)
            out = op

        await self.db.run(work)
        if created is not None:
            await request_ingest(self.evidence.core, user_id, {"evidenceId": str(created)})
        if out is not None and out.type == ent.OP_BROWSER_HANDOVER:
            await self._end_handover(user_id)
        return cast("ent.Operation", out)

    async def cancel(self, user_id: UUID, id_: UUID) -> tuple[ent.Operation, bool]:
        out = None
        changed = False

        async def work() -> None:
            nonlocal out, changed
            await self.locks.lock_user(user_id)
            try:
                op = await self.ops.get(user_id, id_)
            except NotFoundError:
                raise not_found() from None
            if ent.terminal_operation_status(op.status):
                out = op
                return
            op.status = ent.OP_CANCELLED
            op.updated_at = utcnow()
            await self.ops.update(op)
            out = op
            changed = True

        await self.db.run(work)
        return cast("ent.Operation", out), changed
