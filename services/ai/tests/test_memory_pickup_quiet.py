"""The look for missed memories reads the database only after a save failed."""

from __future__ import annotations

import pytest

from app.harness.personal import conversation_memory as cm


class Stop(BaseException):
    pass


async def rounds(monkeypatch, count: int, at_round: dict) -> list[int]:
    """Run the loop for `count` rounds and return the rounds in which it read the database."""
    read: list[int] = []
    passed = 0

    async def sleep(_seconds):
        nonlocal passed
        if passed == count:
            raise Stop
        passed += 1
        at_round.get(passed, lambda: None)()

    async def save_missed(*_args):
        read.append(passed)
        return 0

    monkeypatch.setattr(cm, "_unsaved", False)
    monkeypatch.setattr(cm, "save_missed", save_missed)
    monkeypatch.setattr(cm, "shared_embedder", lambda: object())
    monkeypatch.setattr(cm.asyncio, "sleep", sleep)
    with pytest.raises(Stop):
        await cm.save_missed_forever(object())
    return read


@pytest.mark.asyncio
async def test_without_a_failed_save_nothing_is_read(monkeypatch):
    assert await rounds(monkeypatch, 5, {}) == []


@pytest.mark.asyncio
async def test_one_failed_save_means_one_round_and_then_silence(monkeypatch):
    assert await rounds(monkeypatch, 6, {3: cm.note_failed_save}) == [3]
