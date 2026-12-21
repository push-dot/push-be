from __future__ import annotations

import json
import logging
from uuid import uuid4

import pytest

from app.audit import AuditActor, argument_keys, record_audit_event
from app.framework.log_event import AUDIT_RECORDED, LOGGER_NAME
from tests.cov_fakes import USER, fake_db


def _event_records(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [record for record in caplog.records if record.name == LOGGER_NAME]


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


async def test_record_audit_event_logs_one_structured_event(caplog):
    db, _ = fake_db()
    actor = AuditActor("bot_turn", user_id=USER)
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        event_id = await record_audit_event(
            db,
            event_code="memory.cross_bot_read",
            trigger="bot_turn",
            step="tool.execute",
            actor=actor,
            target_id="bot-2",
            args={"target_bot_id": "bot-2", "query": "비밀"},
        )

    records = _event_records(caplog)
    assert len(records) == 1
    assert records[0].levelno == logging.INFO
    payload = json.loads(records[0].getMessage())
    assert payload["event"] == AUDIT_RECORDED == "audit.recorded"
    assert payload["event_code"] == "memory.cross_bot_read"
    assert payload["step"] == "tool.execute"
    assert payload["arg_names"] == "query,target_bot_id"
    assert payload["audit_id"] == str(event_id)


async def test_record_audit_event_logs_refusals_at_warning(caplog):
    db, _ = fake_db()
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        await record_audit_event(
            db,
            event_code="tool.refused",
            trigger="bot_turn",
            step="policy.check",
            actor=AuditActor("check"),
            refusal_reason="policy_denied",
        )

    records = _event_records(caplog)
    assert len(records) == 1
    assert records[0].levelno == logging.WARNING


async def test_audit_log_never_contains_argument_values(caplog):
    db, _ = fake_db()
    args = {"rrn": "900101-1234567", "api_key": "sk-test-SECRET", "body": "hello private"}
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        await record_audit_event(
            db,
            event_code="tool.executed",
            trigger="bot_turn",
            step="tool.execute",
            actor=AuditActor("bot_turn", user_id=USER),
            args=args,
        )

    output = "".join(record.getMessage() + repr(record.__dict__) for record in caplog.records)
    assert "900101-1234567" not in output
    assert "sk-test-SECRET" not in output
    assert "hello private" not in output


async def test_failed_audit_write_emits_no_log_event(caplog):
    db, _ = fake_db(RuntimeError("db down"))
    with (
        caplog.at_level(logging.INFO, logger=LOGGER_NAME),
        pytest.raises(RuntimeError, match="db down"),
    ):
        await record_audit_event(
            db,
            event_code="tool.executed",
            trigger="bot_turn",
            step="tool.execute",
            actor=AuditActor("bot_turn", user_id=USER),
        )

    assert _event_records(caplog) == []
