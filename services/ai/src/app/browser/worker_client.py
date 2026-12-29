"""HMAC client for the Cloudflare browser-worker (N-105).

Off unless BROWSER_BACKEND=cloudflare and both BROWSER_WORKER_ORIGIN and
BROWSER_WORKER_HMAC_SECRET are set. The worker holds the browser; this module only signs calls.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from typing import Any

import httpx

from app.browser.action_record import SUBMIT_UNKNOWN
from app.config import load_config

_TIMEOUT = 45.0
_PAGE_READER = "00000000-0000-4000-8000-0000000b7075"


def _running() -> tuple[str, str]:
    """(user, job) of the running turn: the Worker reports its browser time to core under both."""
    from app.harness.status import current_run  # the harness imports this module

    run = current_run.get()
    return (run.user_id, run.job_id) if run is not None else ("", "")


class BrowserWorkerError(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status = status
        self.code = code


def enabled() -> bool:
    cfg = load_config()
    return (
        cfg.browser_backend == "cloudflare"
        and bool(cfg.browser_worker_origin)
        and bool(cfg.browser_worker_hmac_secret)
    )


def sign(
    secret: str,
    *,
    ts: str,
    method: str,
    path: str,
    query: str,
    user_id: str,
    body: bytes,
) -> tuple[str, str]:
    body_sha = hashlib.sha256(body).hexdigest()
    message = "\n".join((ts, method.upper(), path, query, user_id, body_sha))
    signature = hmac.new(secret.encode(), message.encode(), hashlib.sha256).hexdigest()
    return signature, body_sha


class BrowserWorkerClient:
    def __init__(
        self,
        origin: str,
        secret: str,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        now: Any = time.time,
    ):
        self.origin = origin.rstrip("/")
        self.secret = secret
        self._transport = transport
        self._now = now

    async def call(self, path: str, *, user_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        if job := _running()[1]:
            payload = {**payload, "jobId": job}
        body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode()
        ts = str(int(self._now()))
        signature, body_sha = sign(
            self.secret, ts=ts, method="POST", path=path, query="", user_id=user_id, body=body
        )
        headers = {
            "content-type": "application/json",
            "x-push-browser-ts": ts,
            "x-push-browser-user": user_id,
            "x-push-browser-sig": signature,
            "x-push-browser-body-sha256": body_sha,
        }
        async with httpx.AsyncClient(transport=self._transport, timeout=_TIMEOUT) as client:
            response = await client.post(self.origin + path, headers=headers, content=body)
        if response.status_code >= 400:
            code = ""
            try:
                payload_json = response.json()
                error = payload_json.get("error") if isinstance(payload_json, dict) else None
                code = str(error.get("code") or "") if isinstance(error, dict) else ""
            except ValueError:
                code = ""
            raise BrowserWorkerError(response.status_code, code or "BROWSER_WORKER_ERROR")
        if not response.content:
            return {}
        data = response.json()
        return data if isinstance(data, dict) else {}

    async def open(self, user_id: str, domain: str) -> dict[str, Any]:
        return await self.call("/session/open", user_id=user_id, payload={"domain": domain})

    async def snapshot(self, user_id: str) -> dict[str, Any]:
        return await self.call("/session/snapshot", user_id=user_id, payload={})

    async def fill(self, user_id: str, snapshot_id: str, fields: dict[str, str]) -> dict[str, Any]:
        return await self.call(
            "/session/fill",
            user_id=user_id,
            payload={"snapshotId": snapshot_id, "fields": fields},
        )

    async def submit(
        self,
        user_id: str,
        *,
        snapshot_id: str,
        label: str,
        form_hash: str,
        approval_id: str,
    ) -> dict[str, Any]:
        return await self.call(
            "/session/submit",
            user_id=user_id,
            payload={
                "snapshotId": snapshot_id,
                "label": label,
                "formHash": form_hash,
                "approvalId": approval_id,
            },
        )

    async def view(self, user_id: str) -> dict[str, Any]:
        return await self.call("/session/view", user_id=user_id, payload={})

    async def live_view(self, user_id: str) -> dict[str, Any]:
        return await self.call("/session/live-view", user_id=user_id, payload={})

    async def end_handover(self, user_id: str) -> dict[str, Any]:
        return await self.call("/session/handover-end", user_id=user_id, payload={})

    async def close(self, user_id: str) -> dict[str, Any]:
        return await self.call("/session/close", user_id=user_id, payload={})

    async def render(self, url: str) -> dict[str, Any]:
        """{url, text} of one public page. The user of the running turn pays for the browser time."""
        from app.harness.reply_lang import turn_lang

        payload = {"url": url}
        if turn_lang.get() == "en":
            payload["locale"] = "en-US"
        return await self.call("/render", user_id=_running()[0] or _PAGE_READER, payload=payload)


def _flatten(result: dict[str, Any]) -> dict[str, Any]:
    """The worker's {status, snapshot, snapshotId} as the local gateway's flat shape."""
    if result.get("status") == "unknown":
        return dict(SUBMIT_UNKNOWN)
    snapshot = result.get("snapshot")
    out = {key: value for key, value in result.items() if key != "snapshot"}
    if isinstance(snapshot, dict):
        out = {**snapshot, **out}
        if "formHash" in snapshot:
            out["form_hash"] = snapshot["formHash"]
    if "snapshotId" in result:
        out["snapshot_id"] = result["snapshotId"]
    if out.get("status") == "submitted":
        out["submitted"] = True
    return out


def reader() -> BrowserWorkerClient:
    cfg = load_config()
    return BrowserWorkerClient(cfg.browser_worker_origin, cfg.browser_worker_hmac_secret)


class RemoteGateway:
    """The same gateway operations, executed by the Cloudflare browser-worker."""

    def __init__(self, client: BrowserWorkerClient | None = None):
        self.client = client or reader()

    async def open(self, ctx: Any, domain: str) -> dict[str, Any]:
        return _flatten(await self.client.open(ctx.user_id, domain))

    async def snapshot(self, ctx: Any) -> dict[str, Any]:
        return _flatten(await self.client.snapshot(ctx.user_id))

    async def fill_form(self, ctx: Any, snapshot_id: str, fields: dict[str, str]) -> dict[str, Any]:
        return _flatten(await self.client.fill(ctx.user_id, snapshot_id, fields))

    async def submit_form(
        self,
        ctx: Any,
        *,
        snapshot_id: str,
        label: str,
        expected_form_hash: str,
        approval_id: str,
    ) -> dict[str, Any]:
        return _flatten(
            await self.client.submit(
                ctx.user_id,
                snapshot_id=snapshot_id,
                label=label,
                form_hash=expected_form_hash,
                approval_id=approval_id,
            )
        )

    async def view(self, ctx: Any) -> dict[str, Any]:
        return _flatten(await self.client.view(ctx.user_id))

    async def live_view(self, ctx: Any) -> dict[str, Any]:
        # The raw Browser Run URL is a credential. core wraps it in a 60s one-time viewer token.
        data = await ctx.core.call(
            "POST", "/api/v1/internal/browser/viewer-token", user_id=ctx.user_id, json={}
        )
        return {
            "status": "live_view",
            "url": str(data.get("url") or ""),
            "expires_in": int(data.get("expiresIn") or 60),
        }

    async def end_handover(self, ctx: Any) -> dict[str, Any]:
        return await self.client.end_handover(ctx.user_id)

    async def close(self, ctx: Any) -> dict[str, Any]:
        return await self.client.close(ctx.user_id)


def gateway_for(browser: Any) -> Any:
    """Cloudflare when explicitly enabled, otherwise the local Playwright gateway."""
    if enabled():
        return RemoteGateway()
    from app.browser.gateway import BrowserGateway

    return BrowserGateway(browser)
