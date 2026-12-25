from pathlib import Path

import pytest

from app.api.errors import error_text
from app.pg_values import PgError


def test_asyncpg_error_keeps_only_sqlstate_and_names():
    asyncpg = pytest.importorskip("asyncpg")  # not installed in the plain test-ai job
    e = asyncpg.UniqueViolationError(
        'duplicate key value violates unique constraint "users_email_key"')
    e.detail = "Key (email)=(someone@example.com) already exists."
    e.constraint_name = "users_email_key"
    e.table_name = "users"
    assert error_text(e) == (
        "database error 23505 constraint_name=users_email_key table_name=users")
    assert "example.com" not in error_text(e)


def test_pgproto_error_keeps_only_sqlstate():
    e = PgError("23505", "duplicate key ... Key (email)=(someone@example.com)")
    assert error_text(e) == "database error 23505"
    assert "example.com" not in error_text(e)


def test_plain_error_is_redacted():
    assert "abc123secret" not in error_text(ValueError("token=abc123secret"))


def test_worker_never_passes_str_err_to_fail_or_dead():
    worker = Path(__file__).resolve().parents[1] / "src/app/queue/worker.py"
    for line in worker.read_text().splitlines():
        assert not ("str(err)" in line and ("db.fail(" in line or ".dead(" in line))
