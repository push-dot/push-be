from __future__ import annotations

from datetime import UTC, datetime
from uuid import uuid4

import pytest

from app.domain import entities as ent


def _op(status: str) -> ent.Operation:
    now = datetime.now(UTC)
    return ent.Operation(id=uuid4(), user_id=uuid4(), type=ent.OP_JOB_ANALYSIS,
                         status=status, created_at=now, updated_at=now)


@pytest.mark.parametrize("status,want", [
    (ent.OP_SUCCEEDED, "succeeded"),
    (ent.OP_NEEDS_INPUT, "interrupted"),
    (ent.OP_CANCELLED, "cancelled"),
    (ent.OP_FAILED, "failed"),
    (ent.OP_QUEUED, None),
    (ent.OP_RUNNING, None),
])
def test_status_maps_to_outcome(status, want):
    assert _op(status).outcome == want


@pytest.mark.parametrize("status", [
    ent.OP_SUCCEEDED, ent.OP_NEEDS_INPUT, ent.OP_CANCELLED, ent.OP_FAILED,
    ent.OP_QUEUED, ent.OP_RUNNING,
])
def test_ended_at_is_updated_at_only_when_outcome_is_set(status):
    op = _op(status)
    assert op.ended_at == (op.updated_at if op.outcome is not None else None)


def test_dump_by_alias_has_outcome_and_ended_at():
    op = _op(ent.OP_SUCCEEDED)
    dumped = op.model_dump(by_alias=True)
    assert dumped["outcome"] == "succeeded"
    assert dumped["endedAt"] == op.updated_at
    pending = _op(ent.OP_RUNNING).model_dump(by_alias=True)
    assert pending["outcome"] is None and pending["endedAt"] is None
