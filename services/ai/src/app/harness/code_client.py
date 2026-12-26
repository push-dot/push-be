from __future__ import annotations

import hashlib
import hmac
import json as jsonlib
import os
import time
from typing import Any

import httpx


class CodeError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _code_plan(plan: str) -> str | None:
    upper = (plan or "").strip().upper()
    if upper in ("PRO", "ULTRA"):
        return upper
    return None


def sign_code_request(
    secret: str,
    ts: str,
    method: str,
    path: str,
    query: str,
    audience: str,
    act_as: str,
    plan: str,
    idempotency: str,
    body: bytes,
    *,
    nonce: str = "",
) -> tuple[str, str]:
    body_sha256 = hashlib.sha256(body).hexdigest()
    message = "\n".join((ts, method.upper(), path, query, audience, act_as, plan, idempotency, nonce, body_sha256))
    signature = hmac.new(secret.encode(), message.encode(), hashlib.sha256).hexdigest()
    return signature, body_sha256


class CodeClient:
    def __init__(self, origin: str, secret: str, transport: httpx.AsyncBaseTransport | None = None):
        self.origin = origin.rstrip("/")
        self.secret = secret
        self._transport = transport

    async def create_bot_session(
        self,
        *,
        user_id: str,
        plan: str,
        bot_id: str,
        conversation_id: str,
        title: str,
        prompt: str = "",
        repo_full_name: str | None = None,
        ref: str | None = None,
        idempotency_key: str,
    ) -> dict[str, Any]:
        code_plan = _code_plan(plan)
        if not code_plan:
            raise CodeError(403, "CODE_PLAN_REQUIRED", "code sessions require the PRO plan")
        # CODE_ORIGIN / CORE_ORIGIN is the gateway host (no /api/v1 suffix); path must match the HMAC.
        sign_path = "/api/v1/internal/code/sessions"
        body_obj = {
            "userId": user_id,
            "title": title,
            "botId": bot_id,
            "conversationId": conversation_id,
            "prompt": prompt,
        }
        if repo_full_name:
            body_obj["repoFullName"] = repo_full_name
        if ref:
            body_obj["ref"] = ref
        body = jsonlib.dumps(body_obj, separators=(",", ":")).encode()
        ts = str(int(time.time()))
        audience = "internal"
        sig, body_sha256 = sign_code_request(
            self.secret, ts, "POST", sign_path, "", audience, user_id.lower(), code_plan, idempotency_key, body)
        headers = {
            "content-type": "application/json",
            "x-push-internal-ts": ts,
            "x-push-code-sig": sig,
            "x-push-body-sha256": body_sha256,
            "x-push-act-as": user_id.lower(),
            "x-push-plan": code_plan,
            "x-push-code-audience": audience,
            "idempotency-key": idempotency_key,
        }
        async with httpx.AsyncClient(transport=self._transport, timeout=30.0) as client:
            response = await client.post(f"{self.origin}{sign_path}", headers=headers, content=body)
        payload: object = {}
        if response.content:
            try:
                payload = response.json()
            except ValueError:
                payload = {}
        if response.status_code >= 400:
            err = payload.get("error") if isinstance(payload, dict) else None
            err = err if isinstance(err, dict) else {}
            raise CodeError(
                response.status_code,
                str(err.get("code") or "BAD_GATEWAY"),
                str(err.get("message") or "code api call failed"),
            )
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, dict) or not data.get("id"):
            raise CodeError(502, "BAD_GATEWAY", "code api call failed")
        return data


def code_from_env() -> CodeClient | None:
    # VPS compose sets CODE_ORIGIN from vars.CORE_ORIGIN (gateway base URL, no /api/v1 suffix).
    origin = (os.environ.get("CODE_ORIGIN", "") or os.environ.get("CORE_ORIGIN", "")).strip()
    secret = os.environ.get("CODE_HMAC_SECRET", "").strip()
    if not origin or not secret:
        return None
    return CodeClient(origin, secret)
