"""The container parent starts real child processes. No Redis and no database."""

from __future__ import annotations

import contextlib
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[1] / "src"
_CLEAR = ("WORKER_PROCESSES", "QUEUE_CONSUMER", "QUEUE_CONCURRENCY", "DB_POOL_MAX_SIZE", "SERVE_API")

KID = """
import json, os, signal, sys, time
from pathlib import Path

keep = ("QUEUE_CONSUMER", "SERVE_API", "QUEUE_CONCURRENCY", "DB_POOL_MAX_SIZE")
out = Path(os.environ["KID_DIR"])
name = os.environ.get("QUEUE_CONSUMER") or "only"
path = out / f"{name}.json"

def dump(signum=None):
    info = {key: os.environ[key] for key in keep if key in os.environ}
    info["pid"] = os.getpid()
    info["argv0"] = sys.argv[0]
    if signum is not None:
        info["signal"] = signum
    temporary = path.with_suffix(".part")
    temporary.write_text(json.dumps(info))
    os.replace(temporary, path)

def stop(signum, _frame):
    dump(signum)
    raise SystemExit(0)

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
number = name.rsplit("-", 1)[-1]
die = os.environ.get("KID_DIE")
if die is None:
    dump()
    if os.environ.get("KID_HOLD") == "1":
        time.sleep(30)
    raise SystemExit(int(os.environ.get("KID_CODE", "0")))
if number == die:
    time.sleep(float(os.environ.get("KID_DELAY", "0.4")))
    dump()
    if os.environ.get("KID_SIGNAL"):
        os.kill(os.getpid(), int(os.environ["KID_SIGNAL"]))
    raise SystemExit(int(os.environ.get("KID_CODE", "0")))
dump()
time.sleep(30)
"""


def _env(folder: Path, **over: str) -> dict[str, str]:
    env = os.environ.copy()
    for key in _CLEAR:
        env.pop(key, None)
    env["PYTHONPATH"] = os.pathsep.join((str(SRC), str(folder)))
    env["KID_DIR"] = str(folder)
    env.update(over)
    return env


def _start(folder: Path, **over: str) -> subprocess.Popen[str]:
    (folder / "kid.py").write_text(KID)
    return subprocess.Popen(
        [sys.executable, "-m", "app.workers.processes", "kid"],
        cwd=folder,
        env=_env(folder, **over),
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )


def _stop(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is None:
        with contextlib.suppress(OSError):
            os.killpg(proc.pid, signal.SIGKILL)
    proc.wait(timeout=5)


def _read(folder: Path, name: str) -> dict[str, object]:
    return json.loads((folder / f"{name}.json").read_text())


def _wait_files(proc: subprocess.Popen[str], folder: Path, names: tuple[str, ...]) -> None:
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if proc.poll() is not None and not all((folder / f"{name}.json").exists() for name in names):
            _stop(proc)
            raise AssertionError(proc.stderr.read() if proc.stderr else "parent ended early")
        if all((folder / f"{name}.json").exists() for name in names):
            return
        time.sleep(0.05)
    _stop(proc)
    raise AssertionError(f"missing {[name for name in names if not (folder / f'{name}.json').exists()]}")


@pytest.mark.parametrize("count", [None, "1", "0"])
def test_one_process_replaces_itself(tmp_path: Path, count: str | None) -> None:
    over = {"QUEUE_CONCURRENCY": "96", "SERVE_API": "1"}
    if count is not None:
        over["WORKER_PROCESSES"] = count
    proc = _start(tmp_path, **over)
    try:
        assert proc.wait(timeout=5) == 0
        got = _read(tmp_path, "only")
    finally:
        _stop(proc)
    assert got["pid"] == proc.pid
    assert str(got["argv0"]).endswith("/kid.py")
    assert got["QUEUE_CONCURRENCY"] == "96"
    assert got["SERVE_API"] == "1"
    assert "QUEUE_CONSUMER" not in got
    assert "signal" not in got


def test_two_children_split_names_port_and_slots(tmp_path: Path) -> None:
    proc = _start(
        tmp_path,
        WORKER_PROCESSES="2",
        QUEUE_CONSUMER="bot",
        SERVE_API="1",
        QUEUE_CONCURRENCY="96",
        DB_POOL_MAX_SIZE="96",
        KID_HOLD="1",
    )
    try:
        _wait_files(proc, tmp_path, ("bot-1", "bot-2"))
        first, second = _read(tmp_path, "bot-1"), _read(tmp_path, "bot-2")
    finally:
        _stop(proc)
    assert first["QUEUE_CONSUMER"] == "bot-1"
    assert second["QUEUE_CONSUMER"] == "bot-2"
    assert first["SERVE_API"] == "1"
    assert second["SERVE_API"] == "0"
    assert first["QUEUE_CONCURRENCY"] == second["QUEUE_CONCURRENCY"] == "48"
    assert first["DB_POOL_MAX_SIZE"] == second["DB_POOL_MAX_SIZE"] == "48"
    assert first["pid"] != proc.pid and second["pid"] != proc.pid


def test_an_odd_share_rounds_up_and_an_unset_value_stays_unset(tmp_path: Path) -> None:
    proc = _start(tmp_path, WORKER_PROCESSES="2", QUEUE_CONCURRENCY="5", DB_POOL_MAX_SIZE="5", KID_HOLD="1")
    try:
        _wait_files(proc, tmp_path, ("ai-worker-1", "ai-worker-2"))
        first, second = _read(tmp_path, "ai-worker-1"), _read(tmp_path, "ai-worker-2")
    finally:
        _stop(proc)
    assert first["QUEUE_CONCURRENCY"] == second["QUEUE_CONCURRENCY"] == "3"
    assert first["DB_POOL_MAX_SIZE"] == second["DB_POOL_MAX_SIZE"] == "3"
    for name in ("ai-worker-1", "ai-worker-2"):
        (tmp_path / f"{name}.json").unlink()
    proc = _start(tmp_path, WORKER_PROCESSES="2", SERVE_API="1", KID_HOLD="1")
    try:
        _wait_files(proc, tmp_path, ("ai-worker-1", "ai-worker-2"))
        first, second = _read(tmp_path, "ai-worker-1"), _read(tmp_path, "ai-worker-2")
    finally:
        _stop(proc)
    assert "QUEUE_CONCURRENCY" not in first and "QUEUE_CONCURRENCY" not in second
    assert "DB_POOL_MAX_SIZE" not in first and "DB_POOL_MAX_SIZE" not in second


def test_sigterm_reaches_both_and_the_parent_exits_0(tmp_path: Path) -> None:
    proc = _start(tmp_path, WORKER_PROCESSES="2", KID_HOLD="1")
    try:
        _wait_files(proc, tmp_path, ("ai-worker-1", "ai-worker-2"))
        os.kill(proc.pid, signal.SIGTERM)
        assert proc.wait(timeout=5) == 0
        first, second = _read(tmp_path, "ai-worker-1"), _read(tmp_path, "ai-worker-2")
    finally:
        _stop(proc)
    assert first["signal"] == signal.SIGTERM
    assert second["signal"] == signal.SIGTERM


def test_a_child_that_exits_3_stops_the_other(tmp_path: Path) -> None:
    proc = _start(tmp_path, WORKER_PROCESSES="2", KID_DIE="1", KID_CODE="3", KID_DELAY="0.4")
    try:
        assert proc.wait(timeout=5) == 3
        second = _read(tmp_path, "ai-worker-2")
    finally:
        _stop(proc)
    assert second["signal"] == signal.SIGTERM


def test_a_child_ended_by_sigkill_exits_137(tmp_path: Path) -> None:
    proc = _start(tmp_path, WORKER_PROCESSES="2", KID_DIE="1", KID_SIGNAL=str(signal.SIGKILL), KID_DELAY="0.2")
    try:
        assert proc.wait(timeout=5) == 128 + signal.SIGKILL
    finally:
        _stop(proc)


def test_a_child_that_exits_0_unasked_makes_the_parent_exit_1(tmp_path: Path) -> None:
    proc = _start(tmp_path, WORKER_PROCESSES="2", KID_DIE="1", KID_CODE="0", KID_DELAY="0.4")
    try:
        assert proc.wait(timeout=5) == 1
        assert _read(tmp_path, "ai-worker-2")["signal"] == signal.SIGTERM
    finally:
        _stop(proc)


def test_the_parent_does_not_import_the_app() -> None:
    text = (SRC / "app/workers/processes.py").read_text()
    assert "import app" not in text
    assert "from app" not in text
