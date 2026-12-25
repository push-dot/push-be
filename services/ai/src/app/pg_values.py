"""What goes over the Postgres wire and comes back: errors, rows, types, parameters and frames."""

from __future__ import annotations

import json
import struct
from datetime import datetime, timezone
from typing import Any, Optional
from uuid import UUID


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
