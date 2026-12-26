from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import time
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Final
from uuid import UUID, uuid4

from starlette.types import Message, Receive, Scope, Send

from app.api.errors import error_body, route_of
from app.api.gateway_secret import secrets_match
from app.domain.entities import IdempotencyRecord
from app.domain.errors import DomainError
from app.ratelimit import SlidingWindow, allow_redis, redis_configured

if TYPE_CHECKING:
    from starlette.types import ASGIApp

    from app.infrastructure.store_idempotency import IdempotencyStore

# Everything else under /api/v1 needs a bearer token. Auth, OAuth callbacks,
# webhooks and image bytes are served by push-be-core, not this service.
_PUBLIC_EXACT: Final = frozenset({"/api/v1/healthz"})
_PUBLIC_SHARE: Final = re.compile(r"^/api/v1/conversations/shared/[^/]+$")
_PENDING_TTL = timedelta(minutes=5)

logger = logging.getLogger(__name__)


def _is_public(path: str, method: str = "GET") -> bool:
    return path in _PUBLIC_EXACT or (
        method == "GET" and _PUBLIC_SHARE.match(path) is not None)


def _client_ip(scope: Scope) -> str:
    """Callers reach this service as gateway (Cloudflare Worker) -> Traefik -> here. Only the
    gateway holds AI_SHARED_SECRET, so cf-connecting-ip, which Cloudflare sets and the gateway
    passes on, is believed only on a request that proves it came through the gateway. Anyone else
    gets the peer address. x-forwarded-for is never read: its left side is client text and its
    right side is the proxy, not the client."""
    headers = dict(scope.get("headers") or [])
    expected = os.environ.get("AI_SHARED_SECRET", "")
    if expected and secrets_match(headers.get(b"x-push-ai-secret", b""), expected):
        forwarded = headers.get(b"cf-connecting-ip", b"").decode(errors="replace").strip()
        if forwarded:
            return forwarded
    return (scope.get("client") or ("", 0))[0] or ""


class ApiMiddleware:
    def __init__(self, app: ASGIApp):
        self.app = app
        self._user_rl = SlidingWindow()
        self._public_rl = SlidingWindow()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        deps = getattr(scope["app"].state, "deps", None)
        if deps is None:
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        if not path.startswith("/api/v1"):
            await self.app(scope, receive, send)
            return
        rid = (scope.get("state") or {}).get("request_id", "")
        now = datetime.now(UTC).timestamp()
        if _is_public(path, scope.get("method", "GET")):
            if not await self._limited(
                    scope, "ip", _client_ip(scope), self._public_rl, 60, now):
                s = max(1, 60 - int(time.time()) % 60)
                await self._error(send, 429, "RATE_LIMITED",
                                  "too many requests", rid,
                                  details={"retryAfterSec": s},
                                  extra_headers=[(b"retry-after", str(s).encode())])
                return
            await self.app(scope, receive, send)
            return
        headers = dict(scope.get("headers") or [])
        authz = headers.get(b"authorization", b"").decode(errors="replace")
        if not authz.startswith("Bearer "):
            await self._error(send, 401, "UNAUTHENTICATED",
                              "missing bearer token", rid)
            return
        try:
            user = await deps.auth.resolve_access_token(authz[7:])
        except DomainError as e:
            logger.warning(
                "auth rejected rid=%s path=%s code=%s status=%s",
                rid, path, e.code, e.status)
            await self._error(send, e.status, e.code, e.message, rid, e.details)
            return
        except Exception as e:
            logger.error(
                "auth failed rid=%s %s %s status=500",
                rid, scope.get("method", ""), route_of(scope), exc_info=e)
            await self._error(send, 500, "INTERNAL", "internal error", rid)
            return
        scope.setdefault("state", {})["user"] = user
        if not await self._limited(
                scope, "user", str(user.id), self._user_rl, 600, now):
            s = max(1, 60 - int(time.time()) % 60)
            await self._error(send, 429, "RATE_LIMITED",
                              "too many requests", rid,
                              details={"retryAfterSec": s},
                              extra_headers=[(b"retry-after", str(s).encode())])
            return

        if scope["method"] != "POST" or path.endswith("/stream"):
            await self.app(scope, receive, send)
            return
        await self._idempotent(scope, receive, send, deps.idem, user, path, rid)

    async def _limited(self, scope: Scope, kind: str, key: str,
                       memory: SlidingWindow, limit: int, now: float) -> bool:
        if redis_configured():
            return await allow_redis(kind, key, limit, memory, now)
        return memory.allow(key or "unknown", limit, now)

    async def _idempotent(self, scope: Scope, receive: Receive, send: Send,
                          idem: IdempotencyStore, user: Any, path: str, rid: str) -> None:
        headers = dict(scope.get("headers") or [])
        key_raw = headers.get(b"idempotency-key", b"").decode(errors="replace")
        try:
            key = UUID(key_raw)
        except (ValueError, AttributeError):
            await self._error(send, 400, "VALIDATION_ERROR",
                              "must be a UUID", rid,
                              {"field": "Idempotency-Key"})
            return
        body = b""
        while True:
            message = await receive()
            if message["type"] == "http.request":
                body += message.get("body") or b""
                if not message.get("more_body"):
                    break
            elif message["type"] == "http.disconnect":
                return
        request_hash = hashlib.sha256(body).hexdigest()
        rec = IdempotencyRecord(
            id=uuid4(), user_id=user.id, key=key, method="POST", path=path,
            request_hash=request_hash,
            created_at=datetime.now(UTC))
        try:
            inserted = await idem.insert_pending(rec)
        except Exception as e:
            logger.error(
                "idempotency insert failed rid=%s POST %s status=500",
                rid, route_of(scope), exc_info=e)
            await self._error(send, 500, "INTERNAL", "internal error", rid)
            return
        if not inserted:
            try:
                existing = await idem.get(user.id, "POST", path, key)
            except Exception as e:
                logger.error(
                    "idempotency read failed rid=%s POST %s status=500",
                    rid, route_of(scope), exc_info=e)
                await self._error(send, 500, "INTERNAL", "internal error", rid)
                return
            if existing.response_status is None and datetime.now(
                    UTC) - existing.created_at > _PENDING_TTL:
                try:
                    await idem.delete_pending(existing.id)
                    inserted = await idem.insert_pending(rec)
                except Exception:
                    logger.exception("idempotency stale pending cleanup failed")
                    inserted = False
            if not inserted:
                if (existing.request_hash != request_hash
                        or existing.response_status is None):
                    await self._error(send, 409, "IDEMPOTENCY_CONFLICT",
                                      "idempotency key conflict", rid)
                    return
                payload = existing.response_body or b""
                replay_headers = [
                    (str(k).encode("latin-1"), str(v).encode("latin-1"))
                    for k, v in (existing.response_headers or [])]
                if not any(k.lower() == b"content-type"
                           for k, _ in replay_headers):
                    replay_headers.append(
                        (b"content-type",
                         b"application/json; charset=utf-8"))
                await send({"type": "http.response.start",
                            "status": existing.response_status,
                            "headers": replay_headers})
                await send({"type": "http.response.body", "body": payload})
                return

        sent = False

        async def replay_receive() -> Message:
            nonlocal sent
            if sent:
                return {"type": "http.disconnect"}
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}

        status = 500
        captured = bytearray()
        start_message: dict[str, Any] = {}
        handler_failed = False

        async def capture_send(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                start_message.update(message)
                status = message["status"]
            elif message["type"] == "http.response.body":
                captured.extend(message.get("body") or b"")

        try:
            await self.app(scope, replay_receive, capture_send)
        except Exception:
            logger.exception("idempotent handler failed rid=%s POST %s status=500", rid, route_of(scope))
            handler_failed = True
        if handler_failed or not (200 <= status < 300):
            try:
                await idem.delete_pending(rec.id)
            except Exception:
                logger.exception("idempotency delete_pending failed rid=%s", rid)
        else:
            resp_headers = [
                [k.decode("latin-1"), v.decode("latin-1")]
                for k, v in (start_message.get("headers") or [])]
            try:
                await idem.complete(rec.id, status, bytes(captured),
                                         resp_headers)
            except Exception:
                logger.exception("idempotency complete failed rid=%s", rid)
        if handler_failed and not start_message:
            await self._error(send, 500, "INTERNAL", "internal error", rid)
            return
        if start_message:
            await send(dict(start_message))
        await send({"type": "http.response.body", "body": bytes(captured)})

    async def _error(self, send: Send, status: int, code: str, message: str,
                     rid: str, details: dict[str, Any] | None = None,
                     extra_headers: list[tuple[bytes, bytes]] | None = None) -> None:
        body = json.dumps(error_body(code, message, rid, details)).encode()
        headers = [(b"content-type", b"application/json; charset=utf-8"),
                   (b"content-length", str(len(body)).encode())]
        headers.extend(extra_headers or [])
        await send({"type": "http.response.start", "status": status,
                    "headers": headers})
        await send({"type": "http.response.body", "body": body})
