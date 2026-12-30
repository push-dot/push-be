"""A finished summary is a file, so the next turn can use it in either process."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import stat
import subprocess
import sys
import time
from pathlib import Path

import pytest
from langchain_core.messages import AIMessage, HumanMessage

from app.harness import memory, summary_handover
from app.harness.memory import memory_update

SRC = Path(__file__).resolve().parents[1] / "src"
CHILD = """
import json, sys
from pathlib import Path
from app.harness import summary_handover as store
store.ROOT = Path(sys.argv[1])
op, thread, dest = sys.argv[2], sys.argv[3], sys.argv[4]
if op == "put":
    store.put_ready(thread, ["m1"], "base", "folded")
elif op == "take":
    Path(dest).write_text(json.dumps(store.take_ready(thread)))
elif op == "begin":
    Path(dest).write_text("1" if store.begin(thread) else "0")
"""


@pytest.fixture
def folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "push-summaries"
    monkeypatch.setattr(summary_handover, "ROOT", root)
    summary_handover._tokens.clear()
    summary_handover._swept_at = float("-inf")
    memory._inflight.clear()
    return root


def _child(root: Path, op: str, thread: str, dest: Path) -> subprocess.Popen[str]:
    script = root.parent / "child.py"
    if not script.exists():
        script.write_text(CHILD)
    env = os.environ.copy()
    env["PYTHONPATH"] = str(SRC) + os.pathsep + env.get("PYTHONPATH", "")
    return subprocess.Popen(
        [sys.executable, str(script), str(root), op, thread, str(dest)],
        env=env,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )


def _wait(procs: list[subprocess.Popen[str]]) -> None:
    try:
        for proc in procs:
            assert proc.wait(timeout=15) == 0, proc.stderr.read() if proc.stderr else ""
    finally:
        for proc in procs:
            if proc.poll() is None:
                os.killpg(proc.pid, 9)
                proc.wait(timeout=5)


def test_one_process_puts_and_another_takes(folder: Path) -> None:
    put = _child(folder, "put", "chat-1", folder.parent / "unused")
    _wait([put])
    dest = folder.parent / "got.json"
    take = _child(folder, "take", "chat-1", dest)
    _wait([take])
    assert json.loads(dest.read_text()) == [["m1"], "base", "folded"]


def test_two_takers_get_the_summary_once(folder: Path) -> None:
    for round_number in range(20):
        thread = f"race-{round_number}"
        summary_handover.put_ready(thread, ["m1"], "base", "folded")
        first = folder.parent / f"a-{round_number}.json"
        second = folder.parent / f"b-{round_number}.json"
        procs = [
            _child(folder, "take", thread, first),
            _child(folder, "take", thread, second),
        ]
        _wait(procs)
        got = [json.loads(path.read_text()) for path in (first, second)]
        assert got.count([["m1"], "base", "folded"]) == 1
        assert got.count(None) == 1


def test_begin_in_two_processes_succeeds_once(folder: Path) -> None:
    first = folder.parent / "begin-a"
    second = folder.parent / "begin-b"
    procs = [
        _child(folder, "begin", "chat-1", first),
        _child(folder, "begin", "chat-1", second),
    ]
    _wait(procs)
    assert sorted(path.read_text() for path in (first, second)) == ["0", "1"]


def test_a_busy_file_that_vanishes_is_claimed(folder: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    folder.mkdir()
    path = folder / "gone.busy"
    path.touch()
    real = Path.stat

    def vanish(self: Path, *args: object, **kwargs: object) -> os.stat_result:
        if self == path:
            os.unlink(self)
            raise FileNotFoundError
        return real(self, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", vanish)
    assert summary_handover._claim(path, "1 token") is True
    assert os.path.exists(path)


def test_end_removes_only_its_own_busy_file(folder: Path) -> None:
    assert summary_handover.begin("chat-1") is True
    summary_handover.end("chat-1")
    assert list(folder.glob("*.busy")) == []
    assert summary_handover.begin("chat-1") is True
    next(folder.glob("*.busy")).write_text("other")
    summary_handover.end("chat-1")
    assert list(folder.glob("*.busy"))


def test_an_old_busy_file_is_taken_over(folder: Path) -> None:
    assert summary_handover.begin("chat-1") is True
    busy = next(folder.glob("*.busy"))
    ago = time.time() - (memory.SUMMARY_DEADLINE_SECONDS * 2 + 30) - 5
    os.utime(busy, (ago, ago))
    assert summary_handover.begin("chat-1") is True
    assert busy.stat().st_mtime > ago + 5


def test_a_broken_file_gives_none(folder: Path) -> None:
    summary_handover.put_ready("chat-1", ["m1"], "base", "folded")
    ready = next(folder.glob("*.json"))
    ready.write_text("{")
    assert summary_handover.take_ready("chat-1") is None


def test_folder_and_files_stay_private_and_unnamed(folder: Path) -> None:
    thread = "thread-secret-not-in-the-name"
    summary_handover.put_ready(thread, ["m1"], "base", "folded")
    summary_handover.note_failed(thread)
    assert summary_handover.begin("other-thread") is True
    assert stat.S_IMODE(folder.stat().st_mode) == 0o700
    names = [child.name for child in folder.iterdir()]
    assert names
    for child in folder.iterdir():
        assert stat.S_IMODE(child.stat().st_mode) == 0o600
        assert thread not in child.name
        assert "secret" not in child.name
    digest = hashlib.sha256(thread.encode()).hexdigest()
    assert any(name.startswith(digest) for name in names)


def test_files_older_than_a_day_are_deleted_when_a_summary_starts(folder: Path) -> None:
    summary_handover.begin("keeper")
    old = folder / "old.json"
    old.write_text("x")
    os.chmod(old, 0o600)
    ago = time.time() - 24 * 60 * 60 - 10
    os.utime(old, (ago, ago))
    summary_handover._swept_at = float("-inf")
    assert summary_handover.begin("newer") is True
    assert not old.exists()
    kept = folder / "kept.json"
    kept.write_text("y")
    os.chmod(kept, 0o600)
    os.utime(kept, (ago, ago))
    assert summary_handover.begin("again") is True
    assert kept.exists()


async def test_an_unwritable_folder_does_not_break_memory_update(
    folder: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    blocked = folder.parent / "blocked"
    blocked.mkdir()
    os.chmod(blocked, 0)
    monkeypatch.setattr(summary_handover, "ROOT", blocked / "summaries")
    monkeypatch.setattr(memory, "plan_chunk", lambda messages, summary: messages)
    monkeypatch.setattr(memory, "_ids", lambda prefix: ["m1"])

    class Model:
        async def ainvoke(self, messages: object, **kwargs: object) -> AIMessage:
            return AIMessage(content="요약")

    caplog.set_level(logging.WARNING)
    try:
        result = await memory_update(
            [HumanMessage(content="hi", id="m1")], "", Model(), thread="secret-thread"
        )
        await memory.settle()
    finally:
        os.chmod(blocked, 0o700)
    assert result is None
    assert "secret-thread" not in caplog.text
    assert "summary store unavailable" in caplog.text
