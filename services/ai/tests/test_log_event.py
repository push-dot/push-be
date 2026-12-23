from __future__ import annotations

import json
import logging

import pytest

from app.framework.log_event import EVENTS, FORBIDDEN_FIELDS, LOGGER_NAME, log_event
from app.harness.runtime import HarnessRuntime
from tests.harness_fakes import run, service


def _payload(text: str = "안녕", **extra) -> dict:
    return {
        "text": text,
        "user_id": "88888888-8888-4888-8888-888888888888",
        "conversation_id": "77777777-7777-4777-8777-777777777777",
        "job_id": "99999999-9999-4999-8999-999999999999",
        "access_mode": "AUTO",
        "ai": None,
        "context": {},
        **extra,
    }


def _event_records(caplog) -> list[logging.LogRecord]:
    return [record for record in caplog.records if record.name == LOGGER_NAME]


async def test_real_turn_emits_only_registered_json_events(caplog):
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        await run(HarnessRuntime(service()), _payload())
    records = _event_records(caplog)
    assert records, "expected structured events from a real turn"
    for record in records:
        payload = json.loads(record.getMessage())
        assert payload["event"] in EVENTS
        assert not (set(payload) & FORBIDDEN_FIELDS)
        for key in payload:
            lowered = key.lower()
            assert not any(part in lowered for part in ("secret", "password", "token", "api_key"))
    assert any(json.loads(record.getMessage())["event"] == "turn.done" for record in records)


@pytest.mark.parametrize("event", sorted(EVENTS))
def test_every_registered_event_emits_json(event, caplog):
    with caplog.at_level(logging.INFO, logger=LOGGER_NAME):
        payload = log_event(event, user_id="u1", conversation_id="c1", count=1)
    assert payload["event"] == event
    records = _event_records(caplog)
    assert len(records) == 1
    assert json.loads(records[0].getMessage()) == payload


def test_unregistered_event_is_rejected():
    with pytest.raises(ValueError, match="unregistered log event"):
        log_event("unknown.event", user_id="u1")


@pytest.mark.parametrize("key", sorted(FORBIDDEN_FIELDS))
def test_forbidden_fields_are_rejected(key):
    with pytest.raises(ValueError, match="forbidden log field"):
        log_event("turn.done", **{key: "value"})


@pytest.mark.parametrize("key", ["access_token", "clientSecret", "api_key_id", "PASSWORD"])
def test_forbidden_key_substrings_are_rejected(key):
    with pytest.raises(ValueError, match="forbidden log field"):
        log_event("turn.done", **{key: "value"})


def test_nested_fields_are_rejected():
    with pytest.raises(ValueError, match="must be a scalar"):
        log_event("turn.done", details={"text": "원문"})


def test_none_fields_are_omitted():
    payload = log_event("turn.done", user_id="u1", count=2, ok=True, skipped=None)
    assert payload == {"event": "turn.done", "level": "info", "user_id": "u1", "count": 2, "ok": True}
