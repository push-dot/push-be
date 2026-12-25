"""Text a person asked for directly, kept as an operation."""

from __future__ import annotations

from collections.abc import Iterable
from typing import cast
from uuid import UUID, uuid4

from app.clock import utcnow
from app.db import DB, NotFoundError
from app.domain import entities as ent
from app.domain.errors import (
    internal,
    not_found,
    validation_field,
)
from app.domain.services.ai import AIGate
from app.domain.validators import code_point_len
from app.infrastructure.store_ai import AiUsageStore
from app.infrastructure.store_applications import ApplicationStore
from app.infrastructure.store_operations import OperationStore


async def record_usage(usage: AiUsageStore, user_id: UUID, op_id: UUID,
                       ai: ent.AiOptions, c: ent.AICompletion,
                       usage_ids: Iterable[UUID] = (), job_id: UUID | str | None = None) -> None:
    await usage.attach_operations(op_id, list(usage_ids))


class AIService:
    def __init__(self, db: DB, gate: AIGate):
        self.db = db
        self.gate = gate
        self.ops = OperationStore(db)
        self.usage = AiUsageStore(db)
        self.applications = ApplicationStore(db)

    async def generate(self, user_id: UUID, ai: ent.AiOptions | None, prompt: str,
                       application_id: UUID, evidence_ids: list[UUID]) -> ent.Operation:
        if ai is None:
            raise validation_field("ai", "required")
        if not prompt or code_point_len(prompt) > 20000:
            raise validation_field("prompt", "prompt must be 1-20000 characters")
        try:
            await self.applications.get(user_id, application_id)
        except NotFoundError:
            raise not_found() from None
        except Exception as err:
            raise internal() from err
        c = await self.gate.complete(user_id, ai, "", prompt)
        op = None

        async def work() -> None:
            nonlocal op
            now = utcnow()
            op_id = uuid4()
            op = ent.Operation(
                id=op_id, user_id=user_id, type=ent.OP_AI_GENERATE,
                application_id=application_id, status=ent.OP_SUCCEEDED,
                result=ent.OperationResult(kind=ent.OP_AI_GENERATE, value={
                    "text": c.text, "citations": [],
                    "usage": {"inputTokens": c.input_tokens,
                              "outputTokens": c.output_tokens}}),
                created_at=now, updated_at=now)
            await self.ops.create(op)
            await record_usage(self.usage, user_id, op_id, ai, c,
                               [c.usage_id] if c.usage_id else [])

        await self.db.run(work)
        return cast("ent.Operation", op)
