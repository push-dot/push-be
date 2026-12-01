from __future__ import annotations
from app.clock import utcnow
from datetime import datetime
from typing import Optional
from uuid import UUID

from app.db import DB, NotFoundError
from app.domain import entities as ent
from app.domain.services.evidence import request_ingest
from app.domain.errors import internal, invalid_transition, not_found
from app.infrastructure.store_ai import AiUsageStore
from app.infrastructure.store_operations import OperationStore



class OperationService:
    def __init__(self, db: DB, evidence_svc):
        self.db = db
        self.ops = OperationStore(db)
        self.locks = AiUsageStore(db)
        self.evidence = evidence_svc

    async def get(self, user_id: UUID, id_: UUID) -> ent.Operation:
        try:
            return await self.ops.get(user_id, id_)
        except NotFoundError:
            raise not_found()
        except Exception:
            raise internal()

    async def submit_input(self, user_id: UUID, id_: UUID, fields: dict,
                           source_id: Optional[UUID]) -> ent.Operation:
        out = None
        created = None

        async def work():
            nonlocal out, created
            # Parallel submits (or a cancel) would otherwise both see NEEDS_INPUT and race.
            await self.locks.lock_user(user_id)
            try:
                op = await self.ops.get(user_id, id_)
            except NotFoundError:
                raise not_found()
            if ent.terminal_operation_status(op.status):
                raise invalid_transition("operation already finished")
            if op.status != ent.OP_NEEDS_INPUT or op.input_request is None:
                raise invalid_transition("operation does not await input")
            if op.type == ent.OP_EVIDENCE_IMPORT:
                created = await self.evidence.complete_import_input(op, fields)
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
        return out

    async def cancel(self, user_id: UUID, id_: UUID) -> ent.Operation:
        out = None

        async def work():
            nonlocal out
            await self.locks.lock_user(user_id)
            try:
                op = await self.ops.get(user_id, id_)
            except NotFoundError:
                raise not_found()
            if ent.terminal_operation_status(op.status):
                out = op
                return
            op.status = ent.OP_CANCELLED
            op.updated_at = utcnow()
            await self.ops.update(op)
            out = op

        await self.db.run(work)
        return out
