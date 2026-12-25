"""pytest plugin (test-only): with SQL_CAPTURE=<file>, record the SQL services/ai sends.

Stores reach the database through Store.q() and DB.q(). Both are wrapped so that what they
return appends the first argument of fetch/fetchrow/fetchval/execute/executemany to
<file> (one JSON string per line), then calls through to whatever the test supplied.
prepare.mjs PREPAREs the captured statements next to the Workers' ones.

Usage: SQL_CAPTURE=/tmp/sql.jsonl uv run --extra test pytest -p sql_capture
       (with scripts/sql-check on PYTHONPATH)
"""

from __future__ import annotations

import json
import os

_METHODS = {"fetch", "fetchrow", "fetchval", "execute", "executemany"}


def _recorded(method, path: str):
    def call(sql, *args, **kwargs):
        if isinstance(sql, str):
            with open(path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(sql, ensure_ascii=False) + "\n")
        return method(sql, *args, **kwargs)

    call._sql_capture = True
    return call


def _record(inner, path: str):
    """Records on the object itself, so callers still get the object they supplied."""
    for name in _METHODS:
        method = getattr(inner, name, None)
        if callable(method) and not getattr(method, "_sql_capture", False):
            try:
                setattr(inner, name, _recorded(method, path))
            except AttributeError:  # asyncpg objects have fixed attributes
                return _Recording(inner, path)
    return inner


class _Recording:
    def __init__(self, inner, path: str):
        self._inner = inner
        self._path = path

    def __getattr__(self, name):
        attr = getattr(self._inner, name)
        if name not in _METHODS or not callable(attr):
            return attr
        return _recorded(attr, self._path)


def pytest_configure(config):
    path = os.environ.get("SQL_CAPTURE")
    if not path:
        return
    from app.db import DB
    from app.infrastructure.store_common import Store

    for cls in (DB, Store):
        original = cls.q

        def q(self, _original=original):
            return _record(_original(self), path)

        cls.q = q
