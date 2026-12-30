"""Each round of the load loop gives unused memory back."""

from __future__ import annotations

import asyncio

import pytest

from app.queue.load_log import give_back_memory, load_loop, memory_tight


async def test_one_round_gives_freed_memory_back(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[int] = []
    task: asyncio.Task[None]

    def trim(amount: int) -> int:
        calls.append(amount)
        task.cancel()
        return 0

    monkeypatch.setattr("app.queue.load_log.LOAD_EVERY_S", 0)
    monkeypatch.setattr("app.queue.load_log._MALLOC_TRIM", trim)
    task = asyncio.create_task(load_loop(lambda: 0))
    with pytest.raises(asyncio.CancelledError):
        await task
    assert calls == [0]


def test_no_malloc_trim_returns_none(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("app.queue.load_log._MALLOC_TRIM", None)
    assert give_back_memory() is None


def _memory(folder, current, limit, inactive) -> None:
    (folder / "memory.current").write_text(f"{current}\n")
    (folder / "memory.max").write_text(f"{limit}\n")
    (folder / "memory.stat").write_text(f"inactive_file {inactive}\n")


def test_used_pages_at_the_limit_are_tight(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("app.queue.load_log.CGROUP", tmp_path)
    _memory(tmp_path, 95, 100, 0)
    assert memory_tight() is True


def test_inactive_file_pages_do_not_count(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("app.queue.load_log.CGROUP", tmp_path)
    _memory(tmp_path, 95, 100, 10)
    assert memory_tight() is False


def test_a_limit_of_max_is_not_tight(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("app.queue.load_log.CGROUP", tmp_path)
    _memory(tmp_path, 95, "max", 0)
    assert memory_tight() is False


def test_a_missing_cgroup_is_not_tight(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("app.queue.load_log.CGROUP", tmp_path / "absent")
    assert memory_tight() is False
