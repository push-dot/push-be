"""Signing in: the address, TLS and SCRAM."""

from __future__ import annotations

import base64
import hashlib
import hmac
import socket
import ssl
import struct
import unicodedata
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse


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
    proof = bytes(a ^ b for a, b in zip(client_key, client_sig, strict=True))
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


def _ssl_context(sslmode: str) -> ssl.SSLContext:
    """Match libpq: ``require`` encrypts without verifying the certificate."""
    ctx = ssl.create_default_context()
    if sslmode == "require":
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    return ctx


def _negotiate_tls(host: str, port: int, sslmode: str
                   ) -> tuple[socket.socket, ssl.SSLContext | None]:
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
