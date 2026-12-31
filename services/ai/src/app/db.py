from __future__ import annotations

import asyncio
import contextvars
import json
import logging
import os
import socket
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any
from uuid import UUID

from app.domain.storable import storable_json, storable_text
from app.framework.turn_times import count_query

logger = logging.getLogger(__name__)

_tx: contextvars.ContextVar[Any | None] = contextvars.ContextVar("tx", default=None)


def is_pool_closed_error(exc: BaseException) -> bool:
    if type(exc).__name__ != "InterfaceError":
        return False
    return "pool is closed" in str(exc).lower()


class NotFoundError(Exception):
    pass


class ConflictError(Exception):
    def __init__(self, current: int):
        super().__init__("revision conflict")
        self.current = current


POOL_IDLE_S = 30.0
APP_NAME = "push-ai"
CHECKPOINTER_IDLE_S = 60.0

# Defaults assume VPS runtime DATABASE_URL uses Neon’s pooled host (-pooler in the
# hostname). Several compose services (push-bot, push-agent, ingest-worker, dispatcher, …)
# each open an asyncpg pool (max default below) plus a small checkpointer pool;
# PgBouncer multiplexes those clients onto far fewer Postgres connections. Do not
# raise DB_POOL_MAX_SIZE against a direct (non-pooler) endpoint—max_connections is
# tied to compute size. push-be-core on Cloudflare Workers uses app.pgproto with
# per-request scope, not these pool env vars.
_DEFAULT_POOL_MIN_SIZE = 0
_DEFAULT_POOL_MAX_SIZE = 10
_DEFAULT_CHECKPOINTER_POOL_MAX_SIZE = 4


def _env_non_negative_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be an integer >= 0") from exc
    if value < 0:
        raise ValueError(f"{name} must be >= 0")
    return value


def _env_pool_max_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be an integer >= 1") from exc
    if value < 1:
        raise ValueError(f"{name} must be >= 1")
    return value


def asyncpg_pool_config() -> dict[str, int]:
    min_size = _env_non_negative_int("DB_POOL_MIN_SIZE", _DEFAULT_POOL_MIN_SIZE)
    max_size = _env_pool_max_int("DB_POOL_MAX_SIZE", _DEFAULT_POOL_MAX_SIZE)
    if min_size > max_size:
        raise ValueError("DB_POOL_MIN_SIZE must be <= DB_POOL_MAX_SIZE")
    return {"min_size": min_size, "max_size": max_size}


def neon_pool_max_size() -> int:
    return _env_pool_max_int("DB_POOL_MAX_SIZE", _DEFAULT_POOL_MAX_SIZE)


async def _init_conn(conn: Any) -> None:
    for t in ("json", "jsonb"):
        await conn.set_type_codec(
            t, encoder=storable_json, decoder=json.loads, schema="pg_catalog")
    # What the workers read and the model writes reaches the database through here.
    for t in ("text", "varchar"):
        await conn.set_type_codec(t, encoder=storable_text, decoder=str, schema="pg_catalog")
    # Counts the round trips of a turn for its turn.first_word line.
    add_logger = getattr(conn, "add_query_logger", None)
    if add_logger is not None:
        add_logger(count_query)
    transport = getattr(conn, "_transport", None)
    get_extra = getattr(transport, "get_extra_info", None)
    sock = get_extra("socket") if get_extra is not None else None
    if sock is None:
        return
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 0)
    except OSError:
        return


def checkpointer_pool_config() -> dict[str, Any]:
    max_size = _env_pool_max_int(
        "CHECKPOINTER_POOL_MAX_SIZE", _DEFAULT_CHECKPOINTER_POOL_MAX_SIZE)
    return {
        "min_size": 0,
        "max_size": max_size,
        "max_idle": CHECKPOINTER_IDLE_S,
        "kwargs": {
            "autocommit": True,
            "prepare_threshold": 0,
            "keepalives": 0,
            "application_name": APP_NAME,
        },
    }


async def _checkpoints_ready(pool: Any, steps: int) -> bool:
    async with pool.connection() as conn:
        found = await (await conn.execute(
            "SELECT to_regclass('checkpoint_migrations') IS NOT NULL AS made")).fetchone()
        if not found["made"]:
            return False
        done = await (await conn.execute("SELECT max(v) AS v FROM checkpoint_migrations")).fetchone()
        return done["v"] is not None and done["v"] >= steps - 1


async def open_chat_checkpointer(database_url: str) -> tuple[Any, Any]:
    from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
    from psycopg.rows import dict_row
    from psycopg.types.json import set_json_dumps
    from psycopg_pool import AsyncConnectionPool

    from app.harness.turn_saves import saver_class

    cfg = checkpointer_pool_config()
    kwargs = dict(cfg["kwargs"])
    kwargs["row_factory"] = dict_row

    async def configure(conn: Any) -> None:
        set_json_dumps(storable_json, context=conn)

    pool = AsyncConnectionPool(
        database_url,
        min_size=cfg["min_size"],
        max_size=cfg["max_size"],
        max_idle=cfg["max_idle"],
        open=False,
        kwargs=kwargs,
        configure=configure,
    )
    await pool.open()
    try:
        saver = saver_class(AsyncPostgresSaver)(conn=pool)
        # setup() asks for the right to make tables even when they exist; the server's login does not have it.
        if not await _checkpoints_ready(pool, len(AsyncPostgresSaver.MIGRATIONS)):
            await saver.setup()
    except Exception:
        await pool.close()
        raise
    return saver, pool


class DB:
    def __init__(self, pool: Any):
        self.pool = pool

    def q(self) -> Any:
        tx = _tx.get()
        return tx if tx is not None else self.pool

    async def do(self, fn: Callable[[], Awaitable[Any]]) -> Any:
        async with self.pool.acquire() as conn, conn.transaction():
            token = _tx.set(conn)
            try:
                return await fn()
            finally:
                _tx.reset(token)

    async def run(self, fn: Callable[[], Awaitable[Any]]) -> Any:
        from app.claimctx import LostClaim
        from app.domain.errors import DomainError, internal
        try:
            return await self.do(fn)
        except (DomainError, LostClaim):
            raise
        except Exception as err:
            # The request or the job that ends with this reports it, with the cause.
            logger.warning("transaction failed", exc_info=True)
            raise internal() from err

    async def revision_guard(self, table: str, id_: UUID, user_id: UUID) -> None:
        row = await self.q().fetchrow(
            f"SELECT revision FROM {table} WHERE id = $1 AND user_id = $2", id_, user_id)
        if row is None:
            raise NotFoundError()
        raise ConflictError(row["revision"])


def unique_violation(err: Exception) -> bool:
    from app.pg_values import UniqueViolationError
    if isinstance(err, UniqueViolationError):
        return True
    name = type(err).__name__
    return name == "UniqueViolationError" or getattr(err, "sqlstate", None) == "23505"


_MIGRATION_LOCK_KEY = 0x707573685F6D6967
_MIGRATION_TRIES = 10
_MIGRATION_LOCK_TIMEOUT = "3s"
_MIGRATION_RETRY_S = 1.0


def migration_file_names(dir_: str) -> list[str]:
    return sorted(
        p.name for p in Path(dir_).iterdir() if p.suffix == ".sql" and p.is_file())


async def pending_migration_names(pool: Any, dir_: str) -> list[str]:
    """Read-only: migration files on disk that are not in schema_migrations yet."""
    names = migration_file_names(dir_)
    async with pool.acquire() as conn:
        try:
            rows = await conn.fetch("SELECT name FROM schema_migrations")
        except Exception as err:
            if getattr(err, "sqlstate", None) == "42P01":
                rows = []
            else:
                raise
        applied = {row["name"] for row in rows}
    return [name for name in names if name not in applied]


async def run_migrations(pool: Any, dir_: str, *, out_of_order: bool = False) -> None:
    """Each file runs in one transaction of its own. A failed run can be started again and goes on
    with the file that failed.

    `out_of_order` also applies files numbered below the newest applied one: production got a few
    later migrations with a hotfix before the files in between."""
    async with pool.acquire() as lock_conn:
        async with lock_conn.transaction():
            await lock_conn.execute(
                "SELECT pg_advisory_xact_lock($1)", _MIGRATION_LOCK_KEY)
            await lock_conn.execute(
                "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
            names = migration_file_names(dir_)
            rows = await lock_conn.fetch("SELECT name FROM schema_migrations")
            applied = {row["name"] for row in rows}
            pending = [name for name in names if name not in applied]
            if applied:
                last_applied = max(applied)
                late = [name for name in pending if name < last_applied]
                if late and not out_of_order:
                    raise RuntimeError(
                        "out-of-order migration files: "
                        f"{', '.join(late)} "
                        f"(applied migrations already reach {last_applied})")
        # asyncpg reports notices to a listener; pgproto prints them in simple().
        listen = getattr(lock_conn, "add_log_listener", None)

        def notice(_conn: object, message: Any) -> None:
            print(message.message, flush=True)

        if listen:
            listen(notice)
        try:
            for name in pending:
                await _apply_migration(lock_conn, name, (Path(dir_) / name).read_text())
        finally:
            if listen:
                lock_conn.remove_log_listener(notice)


async def _apply_migration(conn: Any, name: str, sql: str) -> None:
    script = getattr(conn, "simple", None) or conn.execute
    for attempt in range(1, _MIGRATION_TRIES + 1):
        try:
            async with conn.transaction():
                await conn.execute("SELECT pg_advisory_xact_lock($1)", _MIGRATION_LOCK_KEY)
                # After the advisory lock, so that waiting for another runner is not cut off.
                await conn.execute(f"SET LOCAL lock_timeout = '{_MIGRATION_LOCK_TIMEOUT}'")
                # Another run may have applied it since the list of pending files was read.
                if await conn.fetchval("SELECT 1 FROM schema_migrations WHERE name = $1", name):
                    return
                await script(sql)
                await conn.execute("INSERT INTO schema_migrations (name) VALUES ($1)", name)
            return
        except Exception as err:
            # Deadlock detected, or lock not available.
            if getattr(err, "sqlstate", None) not in ("40P01", "55P03") or attempt == _MIGRATION_TRIES:
                raise
            print(f"migration {name}: no lock on try {attempt}, trying again", flush=True)
            await asyncio.sleep(_MIGRATION_RETRY_S)


def migrations_dir() -> Path:
    """Directory of ``NNNN_*.sql`` files.

    Walks parents of this module so ``db/migrations`` at the repo root is
    found from a laptop checkout. The Worker upload is only ``src/``, so
    the directory is absent there and ``RUN_MIGRATIONS=0`` skips the apply.
    """
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "db" / "migrations"
        if (candidate / "0001_init.sql").is_file():
            return candidate
    return here.parents[1] / "migrations"


def database_driver(database_url: str) -> str:
    explicit = os.environ.get("DB_DRIVER", "").strip().lower()
    if explicit in ("asyncpg", "neon", "pg"):
        return "asyncpg" if explicit == "asyncpg" else "neon"
    host = ""
    try:
        from urllib.parse import urlparse
        host = urlparse(database_url).hostname or ""
    except Exception:
        host = ""
    if host.endswith(".neon.tech"):
        return "neon"
    return "asyncpg"


def pg_transport() -> str:
    explicit = os.environ.get("PG_TRANSPORT", "").strip().lower()
    if explicit in ("tcp", "websocket"):
        return explicit
    return "tcp"


async def _keep_session(_conn: Any) -> None:
    # Nothing in this service leaves something in a session (every SET is LOCAL,
    # every advisory lock belongs to its transaction, no LISTEN, no temporary table).
    # asyncpg rolls back an open transaction in Connection._reset before it calls this,
    # so the extra reset query is not sent.
    return None


async def create_pool(database_url: str) -> Any:
    driver = database_driver(database_url)
    if driver == "neon":
        from app.pgproto import PgPool
        return PgPool(
            database_url,
            transport=pg_transport(),
            max_size=neon_pool_max_size(),
        )
    import asyncpg
    cfg = asyncpg_pool_config()
    url = database_url.replace("?sslmode=disable", "").replace("&sslmode=disable", "")
    # asyncpg's timer per statement would keep the context, and with it the state of the turn that first ran the statement.
    # A statement still leaves with its connection or when the cache is full.
    return await asyncpg.create_pool(
        url,
        init=_init_conn,
        reset=_keep_session,
        min_size=cfg["min_size"],
        max_size=cfg["max_size"],
        max_inactive_connection_lifetime=POOL_IDLE_S,
        max_cached_statement_lifetime=0,
        server_settings={"application_name": APP_NAME},
    )
