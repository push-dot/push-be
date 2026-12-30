"""Each round of the load loop gives unused memory back."""

from __future__ import annotations

import asyncio

import pytest

from app.queue.load_log import give_back_memory, load_loop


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
