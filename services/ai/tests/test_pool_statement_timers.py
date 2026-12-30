"""A statement-cache timer must not keep the turn that first ran the statement."""

import asyncio
import contextvars
import gc
import sys
import weakref
from types import SimpleNamespace

import pytest

from app.db import create_pool


class _Turn:
    pass


class _Statement:
    closed = False


@pytest.mark.asyncio
async def test_create_pool_sets_statement_lifetime_to_zero(monkeypatch):
    captured = {}

    async def record_create_pool(*args, **kwargs):
        captured["args"] = args
        captured["kwargs"] = kwargs
        return object()

    monkeypatch.setitem(
        sys.modules, "asyncpg", SimpleNamespace(create_pool=record_create_pool))
    monkeypatch.setenv("DB_DRIVER", "asyncpg")
    await create_pool("postgresql://u:p@127.0.0.1/x")
    assert captured["kwargs"]["max_cached_statement_lifetime"] == 0


def _timer_keeps_turn(connection, max_lifetime: float) -> bool:
    loop = asyncio.new_event_loop()
    cache = connection._StatementCache(
        loop=loop,
        max_size=10,
        on_remove=lambda _statement: None,
        max_lifetime=max_lifetime,
    )
    try:
        return _put_then_drop(cache)
    finally:
        cache.clear()
        loop.close()


def _put_then_drop(cache) -> bool:
    turn: contextvars.ContextVar[_Turn | None] = contextvars.ContextVar("turn")
    held = _Turn()
    ref = weakref.ref(held)
    token = turn.set(held)

    def plant() -> None:
        cache.put("select 1", _Statement())

    copied = contextvars.copy_context()
    copied.run(plant)
    turn.reset(token)
    del held, copied, token
    gc.collect()
    return ref() is not None


def test_statement_lifetime_timer_keeps_the_turn():
    connection = pytest.importorskip("asyncpg.connection")
    assert _timer_keeps_turn(connection, 0) is False
    assert _timer_keeps_turn(connection, 300) is True
