from datetime import datetime

import pytest
from pydantic import ValidationError

from app.harness.personal.tool_args import ListTasksArgs, UpsertTaskArgs


def test_new_task_requires_a_title_and_forbids_revision():
    with pytest.raises(ValidationError):
        UpsertTaskArgs()
    with pytest.raises(ValidationError):
        UpsertTaskArgs(title="할 일", expected_revision=1)


def test_update_requires_revision_and_a_change():
    with pytest.raises(ValidationError):
        UpsertTaskArgs(task_id="11111111-1111-4111-8111-111111111111", title="x")
    with pytest.raises(ValidationError):
        UpsertTaskArgs(task_id="11111111-1111-4111-8111-111111111111", expected_revision=2)


def test_blank_title_and_naive_due_are_rejected():
    with pytest.raises(ValidationError):
        UpsertTaskArgs(title="   ")
    with pytest.raises(ValidationError):
        UpsertTaskArgs(title="x", due_at=datetime(2026, 10, 22, 12, 0))


def test_valid_shapes_pass():
    created = UpsertTaskArgs(title="  서류   보내기  ", status="waiting")
    assert created.title == "  서류   보내기  "
    updated = UpsertTaskArgs(
        task_id="11111111-1111-4111-8111-111111111111",
        status="done",
        expected_revision=3,
    )
    assert updated.status == "done"
    with pytest.raises(ValidationError):
        ListTasksArgs(limit=200)
