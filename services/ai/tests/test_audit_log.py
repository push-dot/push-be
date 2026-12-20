from __future__ import annotations

from uuid import uuid4

from app.audit import AuditActor, argument_keys, record_audit_event
from tests.cov_fakes import USER, fake_db


def test_argument_keys_keeps_names_and_drops_values():
    args = {"message": "사용자가 쓴 비밀 문장", "target_bot_id": "bot-2", "bad key": "x"}
    assert argument_keys(args) == ["message", "target_bot_id"]
    assert "사용자가 쓴 비밀 문장" not in repr(argument_keys(args))


async def test_record_audit_event_passes_only_keys_to_the_write_function():
    db, conn = fake_db()
    actor = AuditActor("bot_turn", user_id=USER, act_as_user_id=USER)
    event_id = await record_audit_event(
        db,
        event_code="memory.cross_bot_read",
        trigger="bot_turn",
        step="tool.execute",
        actor=actor,
        target_id="bot-2",
        args={"query": "비밀", "target_bot_id": "bot-2"},
        refusal_reason=None,
    )
    _, sql, params = conn.last
    assert "record_bot_audit_event" in sql
    assert params[0] == event_id
    assert params[1:8] == (
        "memory.cross_bot_read",
        "bot_turn",
        "tool.execute",
        "bot_turn",
        USER,
        USER,
        "bot-2",
    )
    assert params[8] == ["query", "target_bot_id"]
    assert params[9] is None
    assert "비밀" not in repr(params)


async def test_record_audit_event_generates_a_distinct_id_per_call():
    db, _ = fake_db()
    actor = AuditActor("user", user_id=uuid4())
    first = await record_audit_event(
        db, event_code="tool.refused", trigger="user", step="policy.check", actor=actor
    )
    second = await record_audit_event(
        db, event_code="tool.refused", trigger="user", step="policy.check", actor=actor
    )
    assert first != second
