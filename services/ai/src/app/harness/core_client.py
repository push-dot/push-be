from __future__ import annotations

import asyncio
import hashlib
import hmac
import http.cookiejar
import json as jsonlib
import time
import weakref
from typing import Any
from urllib.parse import unquote, urlsplit
from uuid import NAMESPACE_URL, uuid5

import httpx

from app.framework.tls import open_client, tls_context
from app.framework.trace import trace_headers

# One client for the process, per event loop. A call with a transport keeps its own.
_clients: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, httpx.AsyncClient] = weakref.WeakKeyDictionary()


class CoreError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _assert_plain_path(path: str) -> None:
    """Model-derived ids end up in paths; refuse anything that could re-route the call."""
    parts = urlsplit(path)
    if parts.scheme or parts.netloc or parts.fragment or not parts.path.startswith("/"):
        raise CoreError(400, "INVALID_ARGS", "invalid core path")
    if any(unquote(seg) in (".", "..") or "\\" in unquote(seg) or "/" in unquote(seg)
           for seg in parts.path.split("/")):
        raise CoreError(400, "INVALID_ARGS", "invalid core path")


def sign_core_request(
    secret: str, ts: str, method: str, path: str, query: str,
    act_as: str, company: str, approval: str, idempotency: str, body: bytes,
) -> str:
    """Must match services/gateway/src/routes/proxy.ts signInternal. The raw secret never leaves this host."""
    body_sha256 = hashlib.sha256(body).hexdigest()
    message = "\n".join((ts, method.upper(), path, query, act_as, company, approval, idempotency, body_sha256))
    return hmac.new(secret.encode(), message.encode(), hashlib.sha256).hexdigest()


def idempotency_key(job_id: str, tool_call_id: str) -> str:
    return str(uuid5(NAMESPACE_URL, f"{job_id}:{tool_call_id}"))


def _shared_client() -> httpx.AsyncClient:
    loop = asyncio.get_running_loop()
    client = _clients.get(loop)
    if client is None or client.is_closed:
        jar = http.cookiejar.CookieJar(policy=http.cookiejar.DefaultCookiePolicy(allowed_domains=[]))
        client = _clients[loop] = httpx.AsyncClient(
            timeout=15, verify=tls_context(), cookies=jar,
            limits=httpx.Limits(max_connections=200, max_keepalive_connections=100, keepalive_expiry=60))
    return client


async def aclose() -> None:
    client = _clients.pop(asyncio.get_running_loop(), None)
    if client is not None and not client.is_closed:
        await client.aclose()


class CoreClient:
    def __init__(self, origin: str, secret: str, transport: httpx.AsyncBaseTransport | None = None, job_token: str | None = None):
        self.origin = origin.rstrip("/")
        self.secret = secret
        self._transport = transport
        self.job_token = job_token

    async def call(
        self,
        method: str,
        path: str,
        *,
        user_id: str,
        company_id: str | None = None,
        json: dict[str, Any] | None = None,
        idempotency_key: str | None = None,
        approval_id: str | None = None,
    ) -> dict[str, Any]:
        _assert_plain_path(path)
        ts = str(int(time.time()))
        body = b"" if json is None else jsonlib.dumps(json, separators=(",", ":")).encode()
        # The gateway checks the HMAC over headers before it reads any body, so the body hash travels as a header.
        headers = {"x-push-act-as": user_id, "x-push-internal-ts": ts, "x-push-body-sha256": hashlib.sha256(body).hexdigest(),
                   **trace_headers()}
        if json is not None:
            headers["content-type"] = "application/json"
        if company_id:
            headers["x-push-company"] = company_id
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        if approval_id:
            headers["x-push-approval"] = approval_id
        if self.job_token:
            headers["authorization"] = "Bearer " + self.job_token
        if self._transport is not None:
            async with open_client(self._transport, 15.0) as client:
                response = await self._send(client, method, path, headers, body, user_id, company_id, approval_id)
        else:
            response = await self._send(_shared_client(), method, path, headers, body, user_id, company_id, approval_id)
        if response.status_code == 204:
            return {}
        payload: object = {}
        if response.content:
            try:
                payload = response.json()
            except ValueError:
                payload = {}
        if 400 <= response.status_code < 500:
            err = payload.get("error") if isinstance(payload, dict) else None
            err = err if isinstance(err, dict) else {}
            raise CoreError(
                response.status_code,
                str(err.get("code") or ""),
                str(err.get("message") or ""),
            )
        response.raise_for_status()
        if isinstance(payload, dict) and "data" in payload:
            data = payload["data"]
            return data if isinstance(data, dict) else {"data": data}
        return payload if isinstance(payload, dict) else {}

    async def _send(self, client: httpx.AsyncClient, method: str, path: str, headers: dict[str, str], body: bytes,
                    user_id: str, company_id: str | None, approval_id: str | None) -> httpx.Response:
        # The gateway re-parses with WHATWG URL, which escapes ^ in paths and ' in queries; httpx does not.
        base, sep, raw_query = path.partition("?")
        url = self.origin + base.replace("^", "%5E") + sep + raw_query.replace("'", "%27")
        request = client.build_request(method, url, headers=headers, content=body)
        # Sign the path and query exactly as they go on the wire.
        wire_path, _, query = request.url.raw_path.decode("ascii").partition("?")
        request.headers["x-push-internal-sig"] = sign_core_request(
            self.secret, headers["x-push-internal-ts"], method, wire_path, query, user_id, company_id or "",
            approval_id or "", request.headers.get("idempotency-key", ""), body)
        return await client.send(request)
