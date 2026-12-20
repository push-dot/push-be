"""M-156: the eval runner's three guards run before any request."""

from __future__ import annotations

import pytest

from eval.safety import UnsafeEvalEnvironment, check_eval_environment, require_safe_eval_environment

SAFE = {
    "APP_ENV": "test",
    "DATABASE_URL": "postgres://push:push@localhost:5432/push?sslmode=disable",
    "EVAL_USER_ID": "88888888-8888-4888-8888-888888888888",
}


def test_safe_environment_passes():
    check_eval_environment(SAFE)
    assert check_eval_environment({"APP_ENV": "development"}) is None


@pytest.mark.parametrize(
    ("patch", "message"),
    [
        ({"APP_ENV": "production"}, "APP_ENV=production"),
        ({"APP_ENV": "staging"}, "APP_ENV=staging"),
        ({"DATABASE_URL": "postgres://u:p@db.neon.tech/prod"}, "db.neon.tech"),
        ({"BILLING_PG_URL": "postgres://u:p@10.0.0.8/prod"}, "10.0.0.8"),
        ({"PGHOST": "prod-db.internal"}, "prod-db.internal"),
        ({"EVAL_USER_ID": "11111111-1111-4111-8111-111111111111"}, "not a known test account"),
        ({"EVAL_ACCOUNT_EMAIL": "owner@company.com"}, "not a test account"),
    ],
)
def test_each_production_signal_is_refused(patch, message):
    with pytest.raises(UnsafeEvalEnvironment, match=message):
        check_eval_environment({**SAFE, **patch})


def test_cli_guard_exits_before_running(capsys):
    with pytest.raises(SystemExit) as stop:
        require_safe_eval_environment({**SAFE, "APP_ENV": "production"})
    assert stop.value.code == 2
    assert "eval safety" in capsys.readouterr().err
