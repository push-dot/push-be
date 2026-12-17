"""User file bytes in R2 (bucket push-files) through its S3 API.

Postgres keeps a source's metadata and its object key (sources.object_key). Rows written before the
move keep their bytes in sources.content; stored_bytes reads whichever the row has.
Config comes from
R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_FILES_BUCKET. The keys are never logged.
"""

from __future__ import annotations

import datetime
import hashlib
import hmac
import os
from typing import Any
from urllib.parse import quote, urlsplit

import httpx

_REGION = "auto"
_SERVICE = "s3"
_TIMEOUT_S = 60


class FilesUnavailable(RuntimeError):
    """A row points at R2 but this process has no R2 config, or R2 answered with an error."""


def _config() -> tuple[str, str, str, str] | None:
    values = tuple(
        os.environ.get(name, "").strip()
        for name in ("R2_ENDPOINT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_FILES_BUCKET")
    )
    return values if all(values) else None  # type: ignore[return-value]


def configured() -> bool:
    return _config() is not None


def workspace_key(conversation_id: Any, name: str) -> str:
    """A harness artifact PDF of one conversation (workspace_files.object_key)."""
    return f"workspace/{conversation_id}/{quote(name, safe='')}"


def source_key(user_id: Any, source_id: Any) -> str:
    return f"sources/{user_id}/{source_id}"


def _hmac(key: bytes, text: str) -> bytes:
    return hmac.new(key, text.encode(), hashlib.sha256).digest()


def sign(
    method: str,
    url: str,
    payload_hash: str,
    access_key: str,
    secret_key: str,
    now: datetime.datetime,
    extra_headers: dict[str, str] | None = None,
) -> dict[str, str]:
    """AWS Signature Version 4 headers for one S3 request (no query string)."""
    parts = urlsplit(url)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    day = amz_date[:8]
    headers = {"host": parts.netloc, "x-amz-content-sha256": payload_hash, "x-amz-date": amz_date}
    headers.update({k.lower(): v.strip() for k, v in (extra_headers or {}).items()})
    names = sorted(headers)
    canonical = "\n".join(
        [
            method,
            quote(parts.path or "/", safe="/-_.~"),
            "",
            "".join(f"{name}:{headers[name]}\n" for name in names),
            ";".join(names),
            payload_hash,
        ]
    )
    scope = f"{day}/{_REGION}/{_SERVICE}/aws4_request"
    to_sign = "\n".join(
        ["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical.encode()).hexdigest()]
    )
    key = _hmac(
        _hmac(_hmac(_hmac(f"AWS4{secret_key}".encode(), day), _REGION), _SERVICE), "aws4_request"
    )
    signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    headers["authorization"] = (
        f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
        f"SignedHeaders={';'.join(names)}, Signature={signature}"
    )
    del headers["host"]
    return headers


async def _request(
    method: str,
    key: str,
    body: bytes = b"",
    content_type: str | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> httpx.Response:
    config = _config()
    if config is None:
        raise FilesUnavailable("R2 is not configured")
    endpoint, access_key, secret_key, bucket = config
    url = f"{endpoint.rstrip('/')}/{bucket}/{quote(key, safe='/-_.~')}"
    extra = {"content-type": content_type} if content_type else None
    headers = sign(
        method,
        url,
        hashlib.sha256(body).hexdigest(),
        access_key,
        secret_key,
        datetime.datetime.now(datetime.UTC),
        extra,
    )
    async with httpx.AsyncClient(timeout=_TIMEOUT_S, transport=transport) as client:
        return await client.request(method, url, content=body or None, headers=headers)


async def get_object(key: str, transport: httpx.AsyncBaseTransport | None = None) -> bytes | None:
    res = await _request("GET", key, transport=transport)
    if res.status_code == 404:
        return None
    if res.status_code != 200:
        raise FilesUnavailable(f"R2 GET answered {res.status_code}")
    return res.content


async def put_object(
    key: str, data: bytes, content_type: str, transport: httpx.AsyncBaseTransport | None = None
) -> None:
    res = await _request("PUT", key, data, content_type, transport=transport)
    if res.status_code != 200:
        raise FilesUnavailable(f"R2 PUT answered {res.status_code}")


async def delete_object(key: str, transport: httpx.AsyncBaseTransport | None = None) -> None:
    res = await _request("DELETE", key, transport=transport)
    if res.status_code not in (200, 204, 404):
        raise FilesUnavailable(f"R2 DELETE answered {res.status_code}")


def _field(row: Any, name: str) -> Any:
    try:
        return row[name]
    except (KeyError, IndexError, TypeError):
        return None


async def stored_bytes(row: Any) -> bytes:
    """A source row's bytes: its R2 object when it has object_key, else the legacy content."""
    key = _field(row, "object_key")
    if key:
        return await get_object(str(key)) or b""
    return bytes(_field(row, "content") or b"")
