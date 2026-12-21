from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.harness import jobs


class _Ctx:
    def __init__(self, job):
        self.job = job
        self.events: list = []

    async def emit(self, kind, data):
        self.events.append((kind, data))


async def _not_cancelled(_job_id):
    return False


async def _state_for(job: dict) -> dict:
    seen: dict = {}

    class Graph:
        async def astream(self, state, **kwargs):
            seen.update(state)
            yield "values", {"operation": {"id": "op-1"}}

    ctx = _Ctx({
        "id": "job-1",
        "user_id": "user-1",
        "conversation_id": "conv-1",
        "payload": {},
        **job,
    })
    await jobs.run_queue_turn(SimpleNamespace(graph=Graph()), ctx, _not_cancelled)
    return seen


@pytest.mark.parametrize(
    ("job", "expected"),
    [
        ({"attempts": 2, "max_attempts": 3}, True),
        ({"attempts": 0, "max_attempts": 3}, False),
        ({"attempts": 0, "max_attempts": 1}, False),
    ],
)
async def test_final_attempt_marks_only_the_last_retry(job, expected):
    assert (await _state_for(job))["final_attempt"] is expected
