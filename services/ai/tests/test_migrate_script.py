"""CLI behavior for scripts/migrate.py --check."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

_MIGRATE = Path(__file__).resolve().parents[1] / "scripts" / "migrate.py"


def _migrate_module():
    spec = importlib.util.spec_from_file_location("migrate_cli", _MIGRATE)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.mark.asyncio
async def test_migrate_check_exits_when_pending(monkeypatch, tmp_path):
    migrate_mod = _migrate_module()

    (tmp_path / "0099_pending.sql").write_text("-- pending")

    async def fake_pending(_pool, _dir):
        return ["0099_pending.sql"]

    class _Pool:
        async def close(self):
            pass

    async def fake_pool(_url):
        return _Pool()

    monkeypatch.setattr("app.db.pending_migration_names", fake_pending)
    monkeypatch.setattr("app.db.create_pool", fake_pool)
    monkeypatch.setattr("app.db.migrations_dir", lambda: tmp_path)
    monkeypatch.setenv("DATABASE_URL", "postgres://push:push@localhost/push")
    monkeypatch.setattr(sys, "argv", ["migrate.py", "--check"])

    with pytest.raises(SystemExit) as exc:
        await migrate_mod.main()
    assert exc.value.code == 1


@pytest.mark.asyncio
async def test_migrate_check_ok_when_none_pending(monkeypatch, tmp_path, capsys):
    migrate_mod = _migrate_module()

    async def fake_pending(_pool, _dir):
        return []

    closed = False

    class _Pool:
        async def close(self):
            nonlocal closed
            closed = True

    async def fake_pool(_url):
        return _Pool()

    monkeypatch.setattr("app.db.pending_migration_names", fake_pending)
    monkeypatch.setattr("app.db.create_pool", fake_pool)
    monkeypatch.setattr("app.db.migrations_dir", lambda: tmp_path)
    monkeypatch.setenv("DATABASE_URL", "postgres://push:push@localhost/push")
    monkeypatch.setattr(sys, "argv", ["migrate.py", "--check"])

    await migrate_mod.main()
    assert "no pending migrations" in capsys.readouterr().out
    assert closed is True
