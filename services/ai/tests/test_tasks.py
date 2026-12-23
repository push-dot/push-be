import asyncio
import json
import logging

from app.framework.log_event import LOGGER_NAME
from app.framework.tasks import _BACKGROUND, spawn


def _events(caplog) -> list[dict]:
    return [
        json.loads(record.getMessage())
        for record in caplog.records
        if record.name == LOGGER_NAME
    ]


async def test_failed_task_logs_task_failed_without_the_message(caplog):
    async def boom() -> None:
        raise ValueError("secret text")

    with caplog.at_level(logging.ERROR, logger=LOGGER_NAME):
        task = spawn(boom(), name="test.boom")
        assert task in _BACKGROUND
        await asyncio.gather(task, return_exceptions=True)
        await asyncio.sleep(0)

    assert task not in _BACKGROUND
    events = _events(caplog)
    assert len(events) == 1
    assert events[0]["event"] == "task.failed"
    assert events[0]["task"] == "test.boom"
    assert events[0]["error_type"] == "ValueError"
    assert all("secret text" not in record.getMessage() for record in caplog.records)


async def test_cancelled_task_logs_nothing(caplog):
    with caplog.at_level(logging.ERROR, logger=LOGGER_NAME):
        task = spawn(asyncio.sleep(10), name="test.cancel")
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await asyncio.sleep(0)

    assert task not in _BACKGROUND
    assert _events(caplog) == []


async def test_successful_task_logs_nothing(caplog):
    async def ok() -> int:
        return 42

    with caplog.at_level(logging.ERROR, logger=LOGGER_NAME):
        task = spawn(ok(), name="test.ok")
        assert task in _BACKGROUND
        assert await task == 42
        await asyncio.sleep(0)

    assert task not in _BACKGROUND
    assert _events(caplog) == []
