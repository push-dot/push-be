from __future__ import annotations

import ast
import os
import re
from pathlib import Path

import pytest

from app.db import (
    _DEFAULT_CHECKPOINTER_POOL_MAX_SIZE,
    _DEFAULT_POOL_MAX_SIZE,
    _DEFAULT_POOL_MIN_SIZE,
    _keep_session,
    asyncpg_pool_config,
    checkpointer_pool_config,
    create_pool,
    neon_pool_max_size,
)

_SRC = Path(__file__).resolve().parents[1] / "src"
_TREES = ("app", "push_bot", "push_agent")
_NEEDLES = ("pg_advisory_lock(", "LISTEN ", "CREATE TEMP")
_FALSE_CONFIG = re.compile(r"set_config\s*\([^)]*,\s*false\s*\)", re.IGNORECASE)
_BARE_SET = re.compile(r"(?i)(?:^|;)\s*SET\s+(?!LOCAL\b)")


def test_asyncpg_pool_defaults(monkeypatch):
    monkeypatch.delenv("DB_POOL_MIN_SIZE", raising=False)
    monkeypatch.delenv("DB_POOL_MAX_SIZE", raising=False)
    cfg = asyncpg_pool_config()
    assert cfg == {
        "min_size": _DEFAULT_POOL_MIN_SIZE,
        "max_size": _DEFAULT_POOL_MAX_SIZE,
    }
    assert neon_pool_max_size() == _DEFAULT_POOL_MAX_SIZE


def test_asyncpg_pool_from_env(monkeypatch):
    monkeypatch.setenv("DB_POOL_MIN_SIZE", "2")
    monkeypatch.setenv("DB_POOL_MAX_SIZE", "20")
    assert asyncpg_pool_config() == {"min_size": 2, "max_size": 20}
    assert neon_pool_max_size() == 20


def test_asyncpg_pool_rejects_min_above_max(monkeypatch):
    monkeypatch.setenv("DB_POOL_MIN_SIZE", "11")
    monkeypatch.setenv("DB_POOL_MAX_SIZE", "10")
    with pytest.raises(ValueError, match="DB_POOL_MIN_SIZE"):
        asyncpg_pool_config()


def test_asyncpg_pool_rejects_non_integer(monkeypatch):
    monkeypatch.setenv("DB_POOL_MAX_SIZE", "lots")
    with pytest.raises(ValueError, match="DB_POOL_MAX_SIZE"):
        asyncpg_pool_config()


def test_asyncpg_pool_rejects_negative(monkeypatch):
    monkeypatch.setenv("DB_POOL_MIN_SIZE", "-1")
    with pytest.raises(ValueError, match="DB_POOL_MIN_SIZE"):
        asyncpg_pool_config()


def test_checkpointer_pool_max_from_env(monkeypatch):
    monkeypatch.delenv("CHECKPOINTER_POOL_MAX_SIZE", raising=False)
    cfg = checkpointer_pool_config()
    assert cfg["max_size"] == _DEFAULT_CHECKPOINTER_POOL_MAX_SIZE
    monkeypatch.setenv("CHECKPOINTER_POOL_MAX_SIZE", "8")
    assert checkpointer_pool_config()["max_size"] == 8


def test_asyncpg_pool_rejects_zero_max(monkeypatch):
    monkeypatch.setenv("DB_POOL_MAX_SIZE", "0")
    with pytest.raises(ValueError, match="DB_POOL_MAX_SIZE must be >= 1"):
        asyncpg_pool_config()
    with pytest.raises(ValueError, match="DB_POOL_MAX_SIZE must be >= 1"):
        neon_pool_max_size()


def test_checkpointer_pool_rejects_zero_max(monkeypatch):
    monkeypatch.setenv("CHECKPOINTER_POOL_MAX_SIZE", "0")
    with pytest.raises(ValueError, match="CHECKPOINTER_POOL_MAX_SIZE must be >= 1"):
        checkpointer_pool_config()


def _sql_of(node: ast.AST) -> list[str]:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, ast.JoinedStr):
        parts = []
        for value in node.values:
            if isinstance(value, ast.Constant) and isinstance(value.value, str):
                parts.append(value.value)
            else:
                parts.append("")
        return ["".join(parts)]
    return []


def test_sources_leave_nothing_in_a_session():
    hits: list[str] = []
    for tree_name in _TREES:
        for path in sorted((_SRC / tree_name).rglob("*.py")):
            text = path.read_text()
            where = f"{tree_name}/{path.name}"
            for needle in _NEEDLES:
                if needle in text:
                    hits.append(f"{where}: {needle}")
            if _FALSE_CONFIG.search(text):
                hits.append(f"{where}: set_config false")
            for sql in _execute_sql(ast.parse(text)):
                if _BARE_SET.search(sql):
                    hits.append(f"{where}: {sql[:60]!r}")
    assert hits == []


def _execute_sql(tree: ast.AST) -> list[str]:
    found: list[str] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not node.args:
            continue
        func = node.func
        name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", "")
        if name == "execute":
            found.extend(_sql_of(node.args[0]))
    return found


async def test_the_pool_skips_the_session_reset_query(monkeypatch):
    captured: dict = {}

    async def fake_pool(*_args, **kwargs):
        captured.update(kwargs)
        return object()

    asyncpg = pytest.importorskip("asyncpg")

    monkeypatch.setattr(asyncpg, "create_pool", fake_pool)
    monkeypatch.delenv("DB_DRIVER", raising=False)
    await create_pool("postgresql://push@localhost/push")
    assert captured["reset"] is _keep_session


async def test_a_returned_connection_drops_an_open_transaction(monkeypatch):
    url = os.environ.get("BILLING_PG_URL", "")
    if not url:
        pytest.skip("BILLING_PG_URL is not set")
    monkeypatch.setenv("DB_POOL_MIN_SIZE", "1")
    monkeypatch.setenv("DB_POOL_MAX_SIZE", "1")
    pool = await create_pool(url)
    try:
        async with pool.acquire() as conn:
            await conn.execute("BEGIN")
            await conn.execute("SET LOCAL statement_timeout = '1s'")
        async with pool.acquire() as conn:
            assert conn.is_in_transaction() is False
            assert await conn.fetchval("SHOW statement_timeout") != "1s"
            assert await conn.fetchval("SELECT 1") == 1
    finally:
        await pool.close()
