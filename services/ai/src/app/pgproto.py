"""Async Postgres wire client.

Workers cannot load asyncpg or psycopg. Neon accepts the same frontend/backend
protocol over ``wss://<endpoint>/v2`` (what ``@neondatabase/serverless`` speaks)
and over TCP from a machine that can open port 5432. This client implements
the subset the API uses: extended-query parameters, interactive transactions,
SCRAM-SHA-256 / md5 / cleartext auth, and text-format codecs for the column
types the stores read back.
"""

from __future__ import annotations

import asyncio
import contextvars
from collections.abc import Iterable
from typing import TYPE_CHECKING, Any

from app.pg_connection import PgConnection
from app.pg_signin import parse_dsn
from app.pg_stream import open_tcp_stream, open_websocket_stream
from app.pg_values import PgError

if TYPE_CHECKING:
    from types import TracebackType


class _LocalConnectionPool:
    """Bounded pool for local uvicorn and scripts (no Workers request scope)."""

    def __init__(self, database_url: str, transport: str, max_size: int):
        self.database_url = database_url
        self.transport = transport
        self.max_size = max(1, max_size)
        self._lock = asyncio.Lock()
        self._idle: list[PgConnection] = []
        self._size = 0
        self._waiters: asyncio.Queue[asyncio.Future[None]] = asyncio.Queue()

    async def _connect(self) -> PgConnection:
        conn = await connect(self.database_url, self.transport)
        return conn

    async def checkout(self) -> PgConnection:
        async with self._lock:
            while self._idle:
                conn = self._idle.pop()
                if not conn.closed:
                    return conn
                self._size -= 1
            if self._size < self.max_size:
                self._size += 1
                need_connect = True
            else:
                need_connect = False
                fut: asyncio.Future[None] = asyncio.get_running_loop().create_future()
                await self._waiters.put(fut)
        if need_connect:
            try:
                return await self._connect()
            except BaseException:
                async with self._lock:
                    self._size -= 1
                    self._notify_waiter()
                raise
        await fut
        return await self.checkout()

    def _notify_waiter(self) -> None:
        while not self._waiters.empty():
            try:
                fut = self._waiters.get_nowait()
            except asyncio.QueueEmpty:
                break
            if not fut.done():
                fut.set_result(None)
                break

    async def checkin(self, conn: PgConnection, *, drop: bool) -> None:
        async with self._lock:
            if drop or conn.closed:
                await conn.close()
                self._size -= 1
            else:
                self._idle.append(conn)
            self._notify_waiter()

    async def close_all(self) -> None:
        async with self._lock:
            idle = self._idle
            self._idle = []
            self._size = 0
            while not self._waiters.empty():
                try:
                    fut = self._waiters.get_nowait()
                except asyncio.QueueEmpty:
                    break
                if not fut.done():
                    fut.cancel()
        for conn in idle:
            await conn.close()


# Workers binds a socket to the request that opened it. A connection stored
# on the isolate is visible to every concurrent invocation; the next request
# treats it as stale, opens another WebSocket, and the two invocations steal
# the socket until the runtime reports "Too many subrequests" or resolves a
# promise on the wrong request. The connection therefore lives in a ContextVar
# set for that fetch, cron run, or workflow step, and is closed before the
# invocation ends. Local uvicorn has no per-request socket rule; it uses a
# bounded pool so concurrent handlers do not serialize on one connection.
class _ScopeState:
    def __init__(self) -> None:
        self.conn: PgConnection | None = None
        self.lock = asyncio.Lock()
        self.token: contextvars.Token[Any] | None = None


_request_state: contextvars.ContextVar[_ScopeState | None] = contextvars.ContextVar(
    "pg_request_state", default=None)


def begin_request_scope() -> _ScopeState:
    state = _ScopeState()
    state.token = _request_state.set(state)
    return state


class PgPool:
    """Postgres connections that are never shared across Workers requests."""

    def __init__(self, database_url: str, transport: str = "tcp", max_size: int = 10):
        self.database_url = database_url
        self.transport = transport
        self.dsn = parse_dsn(database_url)
        self._max_size = max(1, max_size)
        self._local_pool: _LocalConnectionPool | None = None

    def acquire(self) -> _Acquire:
        return _Acquire(self)

    def _request_scope(self) -> _ScopeState | None:
        return _request_state.get()

    def _local_pool_lazy(self) -> _LocalConnectionPool:
        if self._local_pool is None:
            self._local_pool = _LocalConnectionPool(
                self.database_url, self.transport, self._max_size)
        return self._local_pool

    async def _ensure_locked(self, state: _ScopeState) -> PgConnection:
        conn = state.conn
        if conn is not None and not conn.closed:
            return conn
        state.conn = None
        if conn is not None:
            await conn.close()  # releases the stream of a broken exchange
        state.conn = await connect(self.database_url, self.transport)
        return state.conn

    async def _drop_state(self, state: _ScopeState) -> None:
        conn = state.conn
        state.conn = None
        if conn is not None:
            await conn.close()

    async def end_request_scope(self, scope: object) -> None:
        """Close only the connection opened for this request scope."""
        if not isinstance(scope, _ScopeState):
            return
        async with scope.lock:
            await self._drop_state(scope)
        if _request_state.get() is scope and scope.token is not None:
            token = scope.token
            scope.token = None
            try:
                _request_state.reset(token)
            except ValueError:
                _request_state.set(None)

    async def _call(self, method: str, *args: Any) -> Any:
        state = self._request_scope()
        if state is not None:
            async with state.lock:
                conn = await self._ensure_locked(state)
                try:
                    return await getattr(conn, method)(*args)
                except (ConnectionError, asyncio.IncompleteReadError, OSError):
                    await self._drop_state(state)
                    raise
        else:
            pool = self._local_pool_lazy()
            conn = await pool.checkout()
            drop = False
            try:
                return await getattr(conn, method)(*args)
            except (ConnectionError, asyncio.IncompleteReadError, OSError):
                drop = True
                raise
            except BaseException as exc:
                if not isinstance(exc, PgError):
                    drop = True
                raise
            finally:
                await pool.checkin(conn, drop=drop)

    async def execute(self, sql: str, *args: Any) -> str:
        return await self._call("execute", sql, *args)

    async def executemany(self, sql: str, seq: Iterable[Iterable[Any]]) -> None:
        await self._call("executemany", sql, seq)

    async def fetch(self, sql: str, *args: Any) -> Any:
        return await self._call("fetch", sql, *args)

    async def fetchrow(self, sql: str, *args: Any) -> Any:
        return await self._call("fetchrow", sql, *args)

    async def fetchval(self, sql: str, *args: Any) -> Any:
        return await self._call("fetchval", sql, *args)

    async def close(self) -> None:
        if self._local_pool is not None:
            await self._local_pool.close_all()
        current = self._request_scope()
        if current is not None:
            async with current.lock:
                await self._drop_state(current)


class _Acquire:
    def __init__(self, pool: PgPool):
        self.pool = pool
        self.conn: PgConnection | None = None
        self.state: _ScopeState | None = None
        self._local_pool: _LocalConnectionPool | None = None
        self._local_hold = False

    async def __aenter__(self) -> PgConnection:
        state = self.pool._request_scope()
        if state is not None:
            self.state = state
            await state.lock.acquire()
            try:
                self.conn = await self.pool._ensure_locked(state)
                return self.conn
            except Exception:
                state.lock.release()
                raise
        self._local_pool = self.pool._local_pool_lazy()
        self.conn = await self._local_pool.checkout()
        self._local_hold = True
        return self.conn

    async def __aexit__(self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None) -> bool:
        state = self.state
        try:
            if state is not None:
                if exc_type is not None and not isinstance(exc, PgError):
                    await self.pool._drop_state(state)
            elif self._local_hold and self.conn is not None and self._local_pool is not None:
                drop = exc_type is not None and not isinstance(exc, PgError)
                await self._local_pool.checkin(self.conn, drop=drop)
                self._local_hold = False
        finally:
            if state is not None and state.lock.locked():
                state.lock.release()
        return False


async def connect(database_url: str, transport: str = "tcp") -> PgConnection:
    dsn = parse_dsn(database_url)
    if transport == "websocket":
        stream = await open_websocket_stream(dsn)
    else:
        stream = await open_tcp_stream(dsn)
    conn = PgConnection(stream, dsn["user"], dsn["password"], dsn["database"])
    try:
        await conn.start()
    except Exception:
        await stream.close()
        raise
    return conn
