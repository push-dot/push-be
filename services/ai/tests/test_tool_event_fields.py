"""The tool stream event carries server-computed fields only: raw tool results never leave."""

from __future__ import annotations

import json
import re

from app.harness.graph import _tool_event
from app.harness.status import tool_status
from app.harness.tools import RETRY_WARNING

STAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")


def test_ok_event_filters_result_and_computes_fields():
    event = _tool_event(
        "read_page", "ok", "x" * 200, "READ",
        {"url": "https://x.test/a?token=SECRET", "text": "PAGE BODY",
         "changeId": "c1", "status": "ok", "items": [1, 2]},
    )
    dumped = json.dumps(event)
    assert "url" not in dumped
    assert "text" not in dumped
    assert "items" not in dumped
    assert "SECRET" not in dumped
    assert "PAGE BODY" not in dumped
    assert event["result"] == {"changeId": "c1", "status": "ok"}
    assert len(event["summary"]) == 80
    assert event["summary"].endswith("…")
    assert event["label"] == tool_status("read_page")
    assert event["label"] != "read_page"
    assert event["status"] == "done"
    assert STAMP.match(event["endedAt"])


def test_run_event_is_running_without_end_or_result():
    event = _tool_event("read_page", "run", "읽는 중", "READ")
    assert event["status"] == "running"
    assert STAMP.match(event["startedAt"])
    assert "endedAt" not in event
    assert "result" not in event


def test_err_event_drops_oversized_error():
    event = _tool_event("read_page", "err", "읽기 실패", "READ", {"error": "x" * 500})
    assert "result" not in event
    assert event["status"] == "failed"
    assert STAMP.match(event["endedAt"])


def test_started_at_is_echoed():
    event = _tool_event(
        "read_page", "ok", "읽는 중", "READ", started_at="2026-12-20T10:00:00Z")
    assert event["startedAt"] == "2026-12-20T10:00:00Z"
    assert STAMP.match(event["endedAt"])


def test_retried_keeps_warning():
    event = _tool_event("read_page", "ok", "읽는 중", "READ", retried=True)
    assert event["warning"] == RETRY_WARNING


def test_no_result_key_without_result():
    event = _tool_event("read_page", "ok", "읽는 중", "READ")
    assert "result" not in event


def test_wait_event_is_waiting_without_end_or_result():
    event = _tool_event("apply_to_posting", "wait", "지원하는 중", "RISKY_WRITE")
    assert event["status"] == "waiting"
    assert STAMP.match(event["startedAt"])
    assert "endedAt" not in event
    assert "result" not in event
