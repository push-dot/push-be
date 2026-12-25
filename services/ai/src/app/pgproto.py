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
import base64
import hashlib
import hmac
import json
import logging
import os
import socket
import ssl
import struct
import unicodedata
from datetime import datetime, timezone
from typing import Any, Optional
from urllib.parse import parse_qs, unquote, urlparse
from uuid import UUID
import contextvars

from websockets.exceptions import ConnectionClosed


class PgError(Exception):
    def __init__(self, sqlstate: str, message: str):
        super().__init__(f"{sqlstate}: {message}")
        self.sqlstate = sqlstate
        self.message = message


class UniqueViolationError(PgError):
    pass


class Row(dict):
    """asyncpg.Record stand-in: mapping access plus ``dict(row)``."""


_BOOLOID = 16
_BYTEAOID = 17
_INT8OID = 20
_INT2OID = 21
_INT4OID = 23
_JSONOID = 114
_FLOAT4OID = 700
_FLOAT8OID = 701
_DATEOID = 1082
_TIMESTAMPOID = 1114
_TIMESTAMPTZOID = 1184
_NUMERICOID = 1700
_UUIDOID = 2950
_JSONBOID = 3802
_UUIDARRAY = 2951
_TEXTARRAY = 1009
_INT4ARRAY = 1007
_INT8ARRAY = 1016
_JSONBARRAY = 3807


def _i32(n: int) -> bytes:
    return struct.pack("!i", n)


def _i16(n: int) -> bytes:
    return struct.pack("!h", n)


def _cstr(s: str) -> bytes:
    return s.encode() + b"\x00"


def _frame(payload: bytes) -> bytes:
    return _i32(len(payload) + 4) + payload


def _sasl_user(user: str) -> str:
    return user.replace("=", "=3D").replace(",", "=2C")


def _parse_scram_attrs(raw: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for part in raw.split(","):
        key, _, val = part.partition("=")
        out[key] = val
    return out


def scram_client_proof(password: str, client_first_bare: str,
                       server_first: str, client_final_wo_proof: str) -> tuple[str, bytes]:
    """Return (base64 client proof, expected server signature)."""
    attrs = _parse_scram_attrs(server_first)
    salt = base64.b64decode(attrs["s"])
    iterations = int(attrs["i"])
    salted = hashlib.pbkdf2_hmac(
        "sha256", unicodedata.normalize("NFKC", password).encode(),
        salt, iterations)
    client_key = hmac.new(salted, b"Client Key", hashlib.sha256).digest()
    stored_key = hashlib.sha256(client_key).digest()
    auth = f"{client_first_bare},{server_first},{client_final_wo_proof}"
    client_sig = hmac.new(stored_key, auth.encode(), hashlib.sha256).digest()
    proof = bytes(a ^ b for a, b in zip(client_key, client_sig))
    server_key = hmac.new(salted, b"Server Key", hashlib.sha256).digest()
    server_sig = hmac.new(server_key, auth.encode(), hashlib.sha256).digest()
    return base64.b64encode(proof).decode(), server_sig


def parse_dsn(url: str) -> dict[str, Any]:
    raw = url.strip()
    if raw.startswith("postgres://"):
        raw = "postgresql://" + raw[len("postgres://"):]
    parsed = urlparse(raw)
    qs = parse_qs(parsed.query)
    sslmode = (qs.get("sslmode") or ["prefer"])[0]
    return {
        "user": unquote(parsed.username or ""),
        "password": unquote(parsed.password or ""),
        "host": parsed.hostname or "localhost",
        "port": parsed.port or 5432,
        "database": unquote((parsed.path or "/postgres").lstrip("/")) or "postgres",
        "sslmode": sslmode,
    }


def _pg_error(fields: dict[str, str]) -> PgError:
    state = fields.get("C", "XX000")
    message = fields.get("M", "postgres error")
    if state == "23505":
        return UniqueViolationError(state, message)
    return PgError(state, message)


def _parse_error_fields(payload: bytes) -> dict[str, str]:
    fields: dict[str, str] = {}
    i = 0
    while i < len(payload) and payload[i] != 0:
        code = chr(payload[i])
        i += 1
        end = payload.index(b"\x00", i)
        fields[code] = payload[i:end].decode(errors="replace")
        i = end + 1
    return fields


def _parse_ts(text: str) -> datetime:
    s = text.strip().replace(" ", "T", 1)
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    if len(s) >= 3 and s[-3] in "+-" and s[-2:].isdigit():
        s += ":00"
    if len(s) >= 5 and s[-5] in "+-" and s[-4:].isdigit():
        s = s[:-2] + ":" + s[-2:]
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _parse_array(text: str) -> list[str | None]:
    """One-dimensional array literal. An unquoted ``NULL`` is SQL NULL."""
    if text in ("{}", ""):
        return []
    inner = text[1:-1] if text.startswith("{") else text
    out: list[str | None] = []
    buf: list[str] = []
    quoted = False
    was_quoted = False

    def element() -> str | None:
        value = "".join(buf)
        return None if value == "NULL" and not was_quoted else value

    i = 0
    while i < len(inner):
        ch = inner[i]
        if ch == '"':
            quoted = not quoted
            was_quoted = True
        elif ch == "\\" and quoted:
            i += 1
            if i < len(inner):
                buf.append(inner[i])
        elif ch == "," and not quoted:
            out.append(element())
            buf = []
            was_quoted = False
        else:
            buf.append(ch)
        i += 1
    out.append(element())
    return out


def _decode_text(oid: int, text: Optional[str]) -> Any:
    if text is None:
        return None
    if oid == _BOOLOID:
        return text in ("t", "true", "TRUE", "1")
    if oid in (_INT2OID, _INT4OID, _INT8OID):
        return int(text)
    if oid in (_FLOAT4OID, _FLOAT8OID):
        return float(text)
    if oid == _NUMERICOID:
        try:
            return int(text)
        except ValueError:  # fractions, NaN, Infinity
            return float(text)
    if oid in (_JSONOID, _JSONBOID):
        return json.loads(text)
    if oid == _UUIDOID:
        return UUID(text)
    if oid in (_TIMESTAMPOID, _TIMESTAMPTZOID):
        return _parse_ts(text)
    if oid == _DATEOID:
        return _parse_ts(text + "T00:00:00+00:00").date()
    if oid == _BYTEAOID:
        raw = text[2:] if text.startswith("\\x") else text
        try:
            return bytes.fromhex(raw)
        except ValueError:
            return text.encode()
    if oid == _UUIDARRAY:
        return [None if x is None else UUID(x) for x in _parse_array(text)]
    if oid in (_TEXTARRAY, _JSONBARRAY):
        return _parse_array(text)
    if oid in (_INT4ARRAY, _INT8ARRAY):
        return [None if x is None else int(x) for x in _parse_array(text) if x != ""]
    return text


def _bind_param(value: Any) -> tuple[int, Optional[bytes]]:
    """Return (type oid, text bytes or None for SQL NULL)."""
    if value is None:
        return 0, None
    if isinstance(value, bool):
        return _BOOLOID, b"true" if value else b"false"
    if isinstance(value, int) and not isinstance(value, bool):
        return 0, str(value).encode()
    if isinstance(value, float):
        return 0, repr(value).encode()
    if isinstance(value, UUID):
        return 0, str(value).encode()
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return 0, value.isoformat().encode()
    if isinstance(value, (bytes, bytearray)):
        return _BYTEAOID, b"\\x" + bytes(value).hex().encode()
    if isinstance(value, dict):
        return _JSONBOID, json.dumps(value, default=str).encode()
    if isinstance(value, (list, tuple)):
        if not value:
            return _UUIDARRAY, b"{}"
        if all(isinstance(v, UUID) for v in value):
            body = "{" + ",".join(str(v) for v in value) + "}"
            return _UUIDARRAY, body.encode()
        if all(isinstance(v, bool) or isinstance(v, int) for v in value):
            body = "{" + ",".join(str(int(v)) for v in value) + "}"
            return _INT8ARRAY, body.encode()
        return _TEXTARRAY, ("{" + ",".join(map(_array_item, value)) + "}").encode()
    return 0, str(value).encode()


def _array_item(v: Any) -> str:
    if v is None:
        return "NULL"
    return '"' + str(v).replace("\\", "\\\\").replace('"', '\\"') + '"'


def _raise_first_error(replies: list[tuple[bytes, bytes]]) -> None:
    for kind, payload in replies:
        if kind == b"E":
            raise _pg_error(_parse_error_fields(payload))


def _command_tag(replies: list[tuple[bytes, bytes]]) -> str:
    tag = ""
    for kind, payload in replies:
        if kind == b"C":
            tag = payload.split(b"\x00", 1)[0].decode()
    return tag


class ByteStream:
    async def readexactly(self, n: int) -> bytes:
        raise NotImplementedError

    async def write(self, data: bytes) -> None:
        raise NotImplementedError

    async def close(self) -> None:
        return None


class _ReaderStream(ByteStream):
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self._reader = reader
        self._writer = writer

    async def readexactly(self, n: int) -> bytes:
        return await self._reader.readexactly(n)

    async def write(self, data: bytes) -> None:
        self._writer.write(data)
        await self._writer.drain()

    async def close(self) -> None:
        self._writer.close()
        try:
            await self._writer.wait_closed()
        except OSError as exc:  # ssl.SSLError and the TLS shutdown timeout are OSError too
            logging.getLogger(__name__).debug(
                "database connection not closed cleanly: %s", type(exc).__name__)


class BufferedStream(ByteStream):
    """Byte stream over message-oriented sockets (Neon WebSocket frames)."""

    def __init__(self, recv, send, close):
        self._recv = recv
        self._send = send
        self._close = close
        self._buf = bytearray()

    async def readexactly(self, n: int) -> bytes:
        while len(self._buf) < n:
            chunk = await self._recv()
            if not chunk:
                raise ConnectionError("database connection closed")
            if isinstance(chunk, str):
                chunk = chunk.encode()
            self._buf += chunk
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    async def write(self, data: bytes) -> None:
        await self._send(data)

    async def close(self) -> None:
        await self._close()


def _ssl_context(sslmode: str) -> ssl.SSLContext:
    """Match libpq: ``require`` encrypts without verifying the certificate."""
    ctx = ssl.create_default_context()
    if sslmode == "require":
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    return ctx


def _negotiate_tls(host: str, port: int, sslmode: str
                   ) -> tuple[socket.socket, Optional[ssl.SSLContext]]:
    """Open TCP and finish the Postgres SSLRequest.

    The returned socket is still a plain ``socket.socket``. Python 3.12
    rejects an ``SSLSocket`` in ``asyncio.open_connection`` (``TypeError:
    Socket cannot be of type SSLSocket``), so TLS is started by asyncio
    with ``ssl=`` and ``server_hostname``.
    """
    sock = socket.create_connection((host, port), timeout=20)
    try:
        if sslmode == "disable":
            sock.settimeout(None)
            return sock, None
        sock.sendall(struct.pack("!II", 8, 80877103))
        resp = sock.recv(1)
        if resp != b"S":
            if sslmode == "prefer":
                sock.settimeout(None)
                return sock, None
            raise ConnectionError("server refused SSL")
        sock.settimeout(None)
        return sock, _ssl_context(sslmode)
    except Exception:
        sock.close()
        raise


async def open_tcp_stream(dsn: dict) -> ByteStream:
    sock, ctx = await asyncio.to_thread(
        _negotiate_tls, dsn["host"], dsn["port"], dsn["sslmode"])
    kwargs: dict[str, Any] = {"sock": sock}
    if ctx is not None:
        kwargs["ssl"] = ctx
        kwargs["server_hostname"] = dsn["host"]
    # asyncio closes the socket if the handshake fails.
    reader, writer = await asyncio.open_connection(**kwargs)
    return _ReaderStream(reader, writer)


def websocket_url(dsn: dict) -> str:
    """Neon WebSocket endpoint. The host is whatever DATABASE_URL names."""
    return f"wss://{dsn['host']}/v2"


async def open_websocket_stream(dsn: dict) -> ByteStream:
    return await _open_python_websocket(websocket_url(dsn))


async def _open_python_websocket(url: str) -> ByteStream:
    import websockets

    ws = await websockets.connect(url, max_size=None, open_timeout=20)

    async def recv():
        return await ws.recv()

    async def send(data: bytes):
        await ws.send(data)

    async def close():
        await ws.close()

    return BufferedStream(recv, send, close)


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

    async def execute(self, sql: str, *args) -> str:
        _rows, tag = await self._extended(sql, args)
        return tag

    async def executemany(self, sql: str, seq) -> None:
        for params in seq:
            await self.execute(sql, *params)

    async def fetch(self, sql: str, *args) -> list[Row]:
        rows, _tag = await self._extended(sql, args)
        return rows

    async def fetchrow(self, sql: str, *args) -> Optional[Row]:
        rows = await self.fetch(sql, *args)
        return rows[0] if rows else None

    async def fetchval(self, sql: str, *args):
        row = await self.fetchrow(sql, *args)
        if row is None:
            return None
        return next(iter(row.values()))

    def transaction(self):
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

    async def _extended(self, sql: str, args: tuple) -> tuple[list[Row], str]:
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


def _row_description(payload: bytes) -> list[tuple[str, int]]:
    count = struct.unpack("!H", payload[:2])[0]
    cols = []
    i = 2
    for _ in range(count):
        end = payload.index(b"\x00", i)
        name = payload[i:end].decode()
        i = end + 1
        i += 4 + 2
        oid = struct.unpack("!I", payload[i:i + 4])[0]
        i += 4 + 2 + 4 + 2
        cols.append((name, oid))
    return cols


def _data_row(payload: bytes, cols: list[tuple[str, int]]) -> Row:
    count = struct.unpack("!H", payload[:2])[0]
    i = 2
    values = []
    for _ in range(count):
        ln = struct.unpack("!i", payload[i:i + 4])[0]
        i += 4
        if ln < 0:
            values.append(None)
        else:
            values.append(payload[i:i + ln].decode())
            i += ln
    row = Row()
    for idx, (name, oid) in enumerate(cols):
        text = values[idx] if idx < len(values) else None
        row[name] = _decode_text(oid, text)
    return row


class _Transaction:
    def __init__(self, conn: PgConnection):
        self.conn = conn

    async def __aenter__(self):
        await self.conn.simple("BEGIN")
        return self.conn

    async def __aexit__(self, exc_type, exc, tb):
        if exc_type is None:
            await self.conn.simple("COMMIT")
        else:
            try:
                await self.conn.simple("ROLLBACK")
            except Exception:
                self.conn.closed = True
        return False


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
        self.conn: Optional[PgConnection] = None
        self.lock = asyncio.Lock()
        self.token: Optional[contextvars.Token] = None


_request_state: contextvars.ContextVar[Optional[_ScopeState]] = contextvars.ContextVar(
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
        self._local_pool: Optional[_LocalConnectionPool] = None

    def acquire(self):
        return _Acquire(self)

    def _request_scope(self) -> Optional[_ScopeState]:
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

    async def _call(self, method: str, *args):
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

    async def execute(self, sql: str, *args) -> str:
        return await self._call("execute", sql, *args)

    async def executemany(self, sql: str, seq) -> None:
        await self._call("executemany", sql, seq)

    async def fetch(self, sql: str, *args):
        return await self._call("fetch", sql, *args)

    async def fetchrow(self, sql: str, *args):
        return await self._call("fetchrow", sql, *args)

    async def fetchval(self, sql: str, *args):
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
        self.conn: Optional[PgConnection] = None
        self.state: Optional[_ScopeState] = None
        self._local_pool: Optional[_LocalConnectionPool] = None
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

    async def __aexit__(self, exc_type, exc, tb):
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
