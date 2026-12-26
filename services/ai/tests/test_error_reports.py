"""Every unexpected error leaves one Sentry report that says where it happened and nothing of what was in it."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

pytest.importorskip("asyncpg")
AI = Path(__file__).parents[1]
TEXT = "저는 결제 서버의 오류율을 낮췄습니다"

# Case: what its report must say about the place.
CASES = {
    **{method: ["rid-1", method, "/api/v1/things/{id}", "500"] for method in ("GET", "POST", "PUT", "PATCH", "DELETE")},
    "internal": ["rid-1", "POST", "/api/v1/internal/things", "500"],
    "wrapped": ["rid-1", "GET", "/api/v1/wrapped/{id}", "500"],
    "before-first-frame": ["rid-1", "GET", "/api/v1/stream/{when}", "500"],
    "after-first-frame": ["rid-1", "GET", "/api/v1/stream/{when}", "500"],
    "job": ["chat", "3"],
    "notify": ["notify", "3"],
    "chat-job": ["chat", "3"],
    "dispatcher-loop": ["dispatcher periodic task failed"],
    "dispatcher-request": ["POST", "/internal/kick", "500"],
}


@pytest.fixture(scope="module")
def reports() -> dict:
    run = subprocess.run(
        [sys.executable, str(AI / "tests" / "error_reports_process.py")], capture_output=True, text=True, timeout=60,
        env={**os.environ, "PYTHONPATH": f"{AI / 'src'}:{AI}", "TEXT": TEXT, "SENTRY_DSN": "https://key@127.0.0.1/1",
             "OTEL_EXPORTER_OTLP_ENDPOINT": "", "DD_API_KEY": "", "PYTHONIOENCODING": "utf-8"})
    assert run.returncode == 0, run.stderr[-3000:]
    line = next(line for line in run.stdout.splitlines() if line.startswith("RESULTS "))
    return json.loads(line.removeprefix("RESULTS "))


@pytest.mark.parametrize("case", CASES)
def test_one_report_without_the_text(reports, case):
    events = reports[case]
    assert len(events) == 1, [event.get("logentry") for event in events]
    said = events[0].get("logentry") or {}
    place = json.dumps([said.get("message"), said.get("params")], ensure_ascii=False)
    for part in CASES[case]:
        assert part in place, (part, place)
    whole = json.dumps(events[0], ensure_ascii=False)
    assert TEXT not in whole and "오류율" not in whole
