"""M-156: an eval run must prove it is not pointed at production before it sends anything.

The three checks are the database host, APP_ENV and the account the eval will use. They run before a
model, core or Google client is built, so a failed check exits without a single request.
"""

from __future__ import annotations

import os
import sys
from collections.abc import Mapping
from urllib.parse import urlsplit

DEFAULT_TEST_USER = "88888888-8888-4888-8888-888888888888"
_DEFAULT_TEST_USERS = frozenset(
    {
        DEFAULT_TEST_USER,
        "99999999-9999-4999-8999-999999999999",
        "12345678-1234-4678-9234-567812345678",
        "00000000-0000-4000-8000-000000000001",
    }
)
_SAFE_ENVS = frozenset({"", "test", "testing", "ci", "local", "dev", "development"})
_SAFE_DB_HOSTS = frozenset(
    {"localhost", "127.0.0.1", "::1", "db", "postgres", "host.docker.internal"}
)
_SAFE_EMAIL_SUFFIXES = ("@example.com", "@test.local", "@test")


class UnsafeEvalEnvironment(RuntimeError):
    """One of the three eval guards found production."""


def _allowed_db_hosts(env: Mapping[str, str]) -> set[str]:
    extra = {
        host.strip() for host in (env.get("EVAL_ALLOWED_DB_HOSTS") or "").split(",") if host.strip()
    }
    return set(_SAFE_DB_HOSTS) | extra


def _allowed_users(env: Mapping[str, str]) -> set[str]:
    extra = {
        user.strip() for user in (env.get("EVAL_TEST_USER_IDS") or "").split(",") if user.strip()
    }
    return set(_DEFAULT_TEST_USERS) | extra


def _db_hosts(env: Mapping[str, str]) -> list[str]:
    hosts: list[str] = []
    for name in ("DATABASE_URL", "BILLING_PG_URL"):
        raw = (env.get(name) or "").strip()
        if raw:
            hosts.append(urlsplit(raw).hostname or "")
    if (env.get("PGHOST") or "").strip():
        hosts.append((env.get("PGHOST") or "").strip())
    return [host for host in hosts if host]


def check_eval_environment(env: Mapping[str, str] | None = None) -> None:
    """Raise when any of APP_ENV, the DB host or the test account looks like production."""
    env = os.environ if env is None else env
    app_env = (env.get("APP_ENV") or "").strip().lower()
    if app_env not in _SAFE_ENVS:
        raise UnsafeEvalEnvironment(f"APP_ENV={app_env or '(empty)'} is not a test environment")
    allowed_hosts = _allowed_db_hosts(env)
    for host in _db_hosts(env):
        if host not in allowed_hosts:
            raise UnsafeEvalEnvironment(f"database host {host!r} is not a test database")
    user = (env.get("EVAL_USER_ID") or DEFAULT_TEST_USER).strip()
    if user not in _allowed_users(env):
        raise UnsafeEvalEnvironment(f"EVAL_USER_ID={user!r} is not a known test account")
    email = (env.get("EVAL_ACCOUNT_EMAIL") or "").strip().lower()
    if email and not email.endswith(_SAFE_EMAIL_SUFFIXES):
        raise UnsafeEvalEnvironment(f"EVAL_ACCOUNT_EMAIL={email!r} is not a test account")


def require_safe_eval_environment(env: Mapping[str, str] | None = None) -> None:
    """CLI entry: print the reason and exit 2 before any request is made."""
    try:
        check_eval_environment(env)
    except UnsafeEvalEnvironment as err:
        print(f"eval safety: {err}", file=sys.stderr)
        raise SystemExit(2) from err
