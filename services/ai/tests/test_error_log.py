"""No value that caused an error reaches a log line, Sentry or the exporter (framework/error_log.py)."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from app.framework.error_log import chain, error_code, error_line
from tests.test_observability import otlp_server

pytest.importorskip("asyncpg")
AI = Path(__file__).parents[1]
VALUES = [
    "010-1234-5678", "01098765432", "someone@example.com", "900101-1234567", "s3cret-token-value-0001",
    "저는 결제 서버의 오류율을 낮췄습니다",
]


@pytest.fixture(scope="module")
def sinks(tmp_path_factory) -> dict[str, str]:
    events = tmp_path_factory.mktemp("sentry") / "events.jsonl"
    with otlp_server() as server:
        run = subprocess.run(
            [sys.executable, str(AI / "tests" / "error_log_process.py")], capture_output=True, text=True, timeout=60,
            env={**os.environ, "PYTHONPATH": f"{AI / 'src'}:{AI / 'tests'}", "VALUES": json.dumps(VALUES),
                 "EVENTS": str(events), "SENTRY_DSN": "https://key@127.0.0.1/1", "PYTHONIOENCODING": "utf-8",
                 "OTEL_EXPORTER_OTLP_ENDPOINT": f"http://127.0.0.1:{server.server_port}"})
        exported = b"".join(body for path, _headers, body in server.requests if path.endswith("/logs"))
    assert run.returncode == 1, run.stderr[-2000:]
    return {"log": run.stdout + run.stderr, "sentry": events.read_text(encoding="utf-8"),
            "exporter": exported.decode("utf-8", "replace")}


@pytest.mark.parametrize("sink", ["log", "sentry", "exporter"])
def test_no_value_reaches_a_sink(sinks, sink):
    assert sinks[sink]
    for value in [*VALUES, "1234-5678", "someone", "오류율"]:
        assert value not in sinks[sink], value
        assert json.dumps(value)[1:-1] not in sinks[sink], value


def test_an_error_line_has_type_code_and_places(sinks):
    lines = [json.loads(line) for line in sinks["log"].splitlines() if line.startswith('{"event":"error"')]
    by_type = {line["error_type"]: line for line in lines}
    assert {"ValidationError", "UniqueViolationError", "JSONDecodeError", "HTTPStatusError", "DomainError",
            "ExceptionGroup", "ValueError"} <= by_type.keys()
    assert by_type["UniqueViolationError"]["code"] == "23505"
    assert by_type["HTTPStatusError"]["code"] == "400"
    assert by_type["DomainError"]["code"] == "PHONE_TAKEN"
    assert by_type["DomainError"]["caused_by"][0]["code"] == "23505"
    assert all(place.rpartition(":")[2].isdigit() for line in lines for place in line["at"])
    assert any("error_log_process.py:" in place for place in by_type["ValidationError"]["at"])


def test_own_sentences_stay_and_an_error_among_them_is_its_type(sinks):
    assert "database failed again: UniqueViolationError 23505" in sinks["log"]
    assert "validation failed again: ValidationError" in sinks["log"]
    assert "library message of some_library at error_log_process.py:" in sinks["log"]
    assert "python warning UserWarning at error_log_process.py:" in sinks["log"]


def test_sentry_keeps_every_error_with_its_frames(sinks):
    events = [json.loads(line) for line in sinks["sentry"].splitlines()]
    seen = {value["type"] for event in events for value in (event.get("exception") or {}).get("values") or []}
    assert {"ValidationError", "UniqueViolationError", "JSONDecodeError", "HTTPStatusError", "DomainError",
            "ExceptionGroup", "ValueError"} <= seen
    codes = {value["type"]: value["value"] for event in events
             for value in (event.get("exception") or {}).get("values") or []}
    assert codes["DomainError"] == "PHONE_TAKEN"
    assert all(value["stacktrace"]["frames"] for event in events
               for value in (event.get("exception") or {}).get("values") or [] if value["type"] == "ValidationError")


def test_the_code_of_a_foreign_error_is_not_used():
    class Foreign(Exception):
        code = "HONG_GILDONG"

    Foreign.__module__ = "openai"
    assert error_code(Foreign()) == ""


def test_a_loop_of_causes_ends():
    first, second = ValueError(), KeyError()
    first.__cause__, second.__cause__ = second, first
    assert chain(first) == [first, second]
    assert json.loads(error_line(first))["caused_by"] == [{"error_type": "KeyError"}]
