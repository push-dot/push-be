"""The look for missed memories reads the database once after a start, then only after a save failed."""

from __future__ import annotations

import importlib.util

import pytest

from app.harness.personal import conversation_memory as cm


class Stop(BaseException):
    pass


async def rounds(monkeypatch, count: int, at_round: dict, *, module=cm) -> list[int]:
    """Run the loop for `count` rounds and return the rounds in which it read the database."""
    read: list[int] = []
    passed = 0

    async def sleep(_seconds):
        nonlocal passed
        if passed == count:
            raise Stop
        passed += 1
        at_round.get(passed, lambda: None)()

    async def look(*_args):
        read.append(passed)

    if module is cm:
        monkeypatch.setattr(cm, "_unsaved", False)
    monkeypatch.setattr(module, "_round", look)
    monkeypatch.setattr(module, "shared_embedder", lambda: object())
    monkeypatch.setattr(module.asyncio, "sleep", sleep)
    with pytest.raises(Stop):
        await module.save_missed_forever(object())
    return read


@pytest.mark.asyncio
async def test_a_start_looks_once_and_then_nothing_is_read(monkeypatch):
    fresh = importlib.util.module_from_spec(cm.__spec__)
    cm.__spec__.loader.exec_module(fresh)
    assert await rounds(monkeypatch, 5, {}, module=fresh) == [1]


@pytest.mark.asyncio
async def test_without_a_failed_save_nothing_is_read(monkeypatch):
    assert await rounds(monkeypatch, 5, {}) == []


@pytest.mark.asyncio
async def test_one_failed_save_means_one_round_and_then_silence(monkeypatch):
    assert await rounds(monkeypatch, 6, {3: cm.note_failed_save}) == [3]
