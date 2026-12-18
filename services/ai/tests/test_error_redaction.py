from __future__ import annotations

from datetime import UTC, datetime
from uuid import uuid4

from app.api.errors import redact, redact_error, redact_value
from app.infrastructure.store_chat_jobs import ChatJobStore


def test_authorization_headers_and_bearer_tokens_are_masked():
    text = "request failed: Authorization: Bearer sk-live-abc123 and token=hunter2"
    out = redact(text)
    assert "sk-live-abc123" not in out
    assert "hunter2" not in out
    assert "Authorization: ***" in out
    assert "token=***" in out


def test_known_api_token_shapes_are_masked():
    tokens = ["sk-" + "a" * 16, "ghp_" + "b" * 26, "AIza" + "C" * 25]
    out = redact("keys " + " ".join(tokens))
    for token in tokens:
        assert token not in out


def test_redact_value_keeps_shape_and_masks_every_string():
    value = {"message": "Bearer abc.def", "nested": ["token=xyz", {"other": "k"}], "count": 2}
    assert redact_value(value) == {
        "message": "Bearer ***", "nested": ["token=***", {"other": "k"}], "count": 2,
    }
    assert redact_error(value) == redact_value(value)


class FakeDb:
    def __init__(self):
        self.calls = []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        self.calls.append((sql, args))
        return {"status": "RETRY", "attempts": 1, "max_attempts": 3, "queue": "q:chat"}

    async def execute(self, sql, *args):
        self.calls.append((sql, args))
        return "UPDATE 1"


async def test_ai_jobs_error_is_redacted_before_it_is_stored():
    db = FakeDb()
    store = ChatJobStore(db)
    now = datetime.now(UTC)
    await store.worker_fail(uuid4(), {"message": "Authorization: Bearer top-secret"}, now)
    await store.worker_fail_final(uuid4(), {"message": "token=another-secret"}, now)
    await store.finish(uuid4(), "FAILED", "password=chat-secret")
    stored = [db.calls[0][1][1], db.calls[1][1][1], db.calls[2][1][2]]
    assert all("top-secret" not in str(value) for value in stored)
    assert all("another-secret" not in str(value) for value in stored)
    assert all("chat-secret" not in str(value) for value in stored)
    assert "Authorization: ***" in str(stored[0])
    assert "token=***" in str(stored[1])
    assert "password=***" in str(stored[2])
