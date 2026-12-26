"""One Postgres connection and its transaction."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import struct
from collections.abc import Iterable
from typing import TYPE_CHECKING, Any

from websockets.exceptions import ConnectionClosed

from app.pg_signin import _parse_scram_attrs, _sasl_user, scram_client_proof
from app.pg_stream import ByteStream
from app.pg_values import (
    _JSONBOID,
    _JSONOID,
    PgError,
    Row,
    _bind_param,
    _command_tag,
    _cstr,
    _data_row,
    _frame,
    _i16,
    _i32,
    _parse_error_fields,
    _pg_error,
    _raise_first_error,
    _row_description,
)

if TYPE_CHECKING:
    from types import TracebackType


class PgConnection:
    def __init__(self, stream: ByteStream, user: str, password: str, database: str):
        self.stream = stream
        self.user = user
        self.password = password
        self.database = database
        self.closed = False
        self._released = False
        self._pushback: tuple[bytes, bytes] | None = None
        # One request/response exchange at a time. Two tasks sharing the
        # connection (gather inside a transaction) would read each other's rows.
        self._lock = asyncio.Lock()

    async def start(self) -> None:
        params = b"".join((
            _cstr("user"), _cstr(self.user),
            _cstr("database"), _cstr(self.database),
            _cstr("DateStyle"), _cstr("ISO"),
            _cstr("extra_float_digits"), _cstr("2"),
            b"\x00",
        ))
        body = _i32(196608) + params
        await self.stream.write(_i32(len(body) + 4) + body)
        await self._authenticate()

    async def _read(self) -> tuple[bytes, bytes]:
        if self._pushback is not None:
            msg = self._pushback
            self._pushback = None
            return msg
        kind = await self.stream.readexactly(1)
        ln = struct.unpack("!i", await self.stream.readexactly(4))[0]
        payload = await self.stream.readexactly(ln - 4) if ln > 4 else b""
        return kind, payload

    async def _authenticate(self) -> None:
        while True:
            kind, payload = await self._read()
            if kind == b"R":
                code = struct.unpack("!i", payload[:4])[0]
                if code == 0:
                    continue
                if code == 3:
                    await self._password_message(self.password)
                    continue
                if code == 5:
                    salt = payload[4:8]
                    inner = hashlib.md5(
                        (self.password + self.user).encode()).hexdigest().encode()
                    digest = "md5" + hashlib.md5(inner + salt).hexdigest()
                    await self._password_message(digest)
                    continue
                if code == 10:
                    await self._scram(payload[4:])
                    continue
                if code in (11, 12):
                    continue
                raise PgError("28000", f"unsupported auth code {code}")
            if kind == b"E":
                raise _pg_error(_parse_error_fields(payload))
            if kind in (b"S", b"K", b"N"):
                continue
            if kind == b"Z":
                return
            raise PgError("08006", f"unexpected startup message {kind!r}")

    async def _password_message(self, text: str) -> None:
        payload = _cstr(text)
        await self.stream.write(b"p" + _frame(payload))

    async def _scram(self, mech_payload: bytes) -> None:
        mechs = []
        i = 0
        while i < len(mech_payload) and mech_payload[i] != 0:
            end = mech_payload.index(b"\x00", i)
            mechs.append(mech_payload[i:end].decode())
            i = end + 1
        if "SCRAM-SHA-256" not in mechs:
            raise PgError("28000", "server did not offer SCRAM-SHA-256")
        nonce = base64.b64encode(os.urandom(18)).decode().rstrip("=")
        bare = f"n={_sasl_user(self.user)},r={nonce}"
        client_first = "n,," + bare
        initial = _cstr("SCRAM-SHA-256") + _i32(len(client_first)) + client_first.encode()
        await self.stream.write(b"p" + _frame(initial))
        kind, payload = await self._read()
        if kind == b"E":
            raise _pg_error(_parse_error_fields(payload))
        if kind != b"R" or struct.unpack("!i", payload[:4])[0] != 11:
            raise PgError("08006", "expected SASL continue")
        server_first = payload[4:].decode()
        attrs = _parse_scram_attrs(server_first)
        if not attrs.get("r", "").startswith(nonce):
            raise PgError("28000", "SCRAM nonce mismatch")
        final_wo = "c=biws,r=" + attrs["r"]
        proof, server_sig = scram_client_proof(
            self.password, bare, server_first, final_wo)
        client_final = final_wo + ",p=" + proof
        await self.stream.write(b"p" + _frame(client_final.encode()))
        verified = False
        while True:
            kind, payload = await self._read()
            if kind == b"E":
                raise _pg_error(_parse_error_fields(payload))
            code = struct.unpack("!i", payload[:4])[0] if kind == b"R" else None
            if code == 12:
                got = _parse_scram_attrs(payload[4:].decode()).get("v", "")
                expect = base64.b64encode(server_sig).decode()
                if not hmac.compare_digest(got.encode(), expect.encode()):
                    raise PgError("28000", "SCRAM server signature mismatch")
                verified = True
                continue
            if code is not None and code != 0:
                raise PgError("08006", f"unexpected SASL auth code {code}")
            # RFC 5802: the server is authenticated only by its signature.
            if not verified:
                raise PgError("28000", "SCRAM server signature missing")
            if code is None:
                self._pushback = (kind, payload)
            return

    async def _roundtrip(self, packet: bytes) -> list[tuple[bytes, bytes]]:
        """Send one request and read every reply up to ReadyForQuery.

        Replies are read in full before any is decoded. An exchange cut
        short (cancel, timeout, transport error) closes the connection, so
        unread replies can never answer the next query.
        """
        async with self._lock:
            if self.closed:
                raise ConnectionError("database connection closed")
            try:
                await self.stream.write(packet)
                replies: list[tuple[bytes, bytes]] = []
                while (reply := await self._read())[0] != b"Z":
                    replies.append(reply)
                return replies
            except BaseException:
                self.closed = True
                raise

    async def simple(self, sql: str) -> str:
        replies = await self._roundtrip(b"Q" + _frame(_cstr(sql)))
        _raise_first_error(replies)
        for kind, payload in replies:
            if kind == b"N":
                print(_parse_error_fields(payload).get("M", ""), flush=True)
        return _command_tag(replies)

    async def execute(self, sql: str, *args: Any) -> str:
        _rows, tag = await self._extended(sql, args)
        return tag

    async def executemany(self, sql: str, seq: Iterable[Iterable[Any]]) -> None:
        for params in seq:
            await self.execute(sql, *params)

    async def fetch(self, sql: str, *args: Any) -> list[Row]:
        rows, _tag = await self._extended(sql, args)
        return rows

    async def fetchrow(self, sql: str, *args: Any) -> Row | None:
        rows = await self.fetch(sql, *args)
        return rows[0] if rows else None

    async def fetchval(self, sql: str, *args: Any) -> Any:
        row = await self.fetchrow(sql, *args)
        if row is None:
            return None
        return next(iter(row.values()))

    def transaction(self) -> _Transaction:
        return _Transaction(self)

    async def _describe_params(self, sql: str, oids: list[int]) -> list[int]:
        """Parse *sql* and return the parameter types Postgres inferred."""
        parse = (_cstr("") + _cstr(sql) + _i16(len(oids))
                 + b"".join(_i32(o) for o in oids))
        replies = await self._roundtrip(
            b"P" + _frame(parse) + b"D" + _frame(b"S" + _cstr(""))
            + b"S" + _frame(b""))
        _raise_first_error(replies)
        inferred = list(oids)
        for kind, payload in replies:
            if kind == b"t":
                n = struct.unpack("!h", payload[:2])[0]
                inferred = [struct.unpack("!i", payload[2 + 4 * i:6 + 4 * i])[0]
                            for i in range(n)]
        return inferred

    async def _extended(self, sql: str, args: tuple[Any, ...]) -> tuple[list[Row], str]:
        bound = [_bind_param(a) for a in args]
        lists = [i for i, a in enumerate(args) if isinstance(a, (list, tuple))]
        if lists:
            # asyncpg encodes a Python list by the column's type: jsonb gets
            # JSON, arrays get an array literal. Ask Postgres which one it is
            # instead of guessing from the elements (an empty attachments list
            # would otherwise be sent as uuid[] into a jsonb column).
            probe = [0 if i in lists else oid for i, (oid, _) in enumerate(bound)]
            inferred = await self._describe_params(sql, probe)
            for i in lists:
                oid = inferred[i] if i < len(inferred) else 0
                if oid in (_JSONOID, _JSONBOID):
                    bound[i] = (oid, json.dumps(
                        list(args[i]), default=str).encode())
                elif oid:
                    bound[i] = (oid, bound[i][1])
        oids = b"".join(_i32(oid) for oid, _ in bound)
        parse = _cstr("") + _cstr(sql) + _i16(len(bound)) + oids
        values = b""
        for _oid, raw in bound:
            if raw is None:
                values += _i32(-1)
            else:
                values += _i32(len(raw)) + raw
        bind = (
            _cstr("") + _cstr("") + _i16(0) + _i16(len(bound)) + values + _i16(0)
        )
        describe = b"P" + _cstr("")
        execute = _cstr("") + _i32(0)
        packet = (
            b"P" + _frame(parse)
            + b"B" + _frame(bind)
            + b"D" + _frame(describe)
            + b"E" + _frame(execute)
            + b"S" + _frame(b"")
        )
        replies = await self._roundtrip(packet)
        _raise_first_error(replies)
        rows: list[Row] = []
        cols: list[tuple[str, int]] = []
        for kind, payload in replies:
            if kind == b"T":
                cols = _row_description(payload)
            elif kind == b"D":
                rows.append(_data_row(payload, cols))
        return rows, _command_tag(replies)

    async def close(self) -> None:
        if self._released:
            return
        self._released = True
        if not self.closed:
            self.closed = True
            try:
                await self.stream.write(b"X" + _frame(b""))
            except (OSError, ConnectionClosed) as exc:
                logging.getLogger(__name__).debug(
                    "database connection not said goodbye: %s", type(exc).__name__)
        await self.stream.close()


class _Transaction:
    def __init__(self, conn: PgConnection):
        self.conn = conn

    async def __aenter__(self) -> PgConnection:
        await self.conn.simple("BEGIN")
        return self.conn

    async def __aexit__(self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None) -> bool:
        if exc_type is None:
            await self.conn.simple("COMMIT")
        else:
            try:
                await self.conn.simple("ROLLBACK")
            except Exception:
                self.conn.closed = True
        return False
