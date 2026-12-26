"""Code API client posts to the same path it signs (gateway origin, no /api/v1 suffix)."""

from __future__ import annotations

import hashlib
import json

import httpx

from app.harness.code_client import CodeClient, sign_code_request

GATEWAY = "https://push-be-staging.youngjoon568.workers.dev"
USER = "00000000-0000-4000-8000-000000000001"
BOT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
CONV = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
PATH = "/api/v1/internal/code/sessions"
SECRET = "test-secret"


async def test_create_bot_session_url_matches_signed_path():
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["method"] = request.method
        seen["url"] = str(request.url)
        seen["path"] = request.url.path
        seen["headers"] = request.headers
        seen["body"] = request.content
        return httpx.Response(
            201,
            json={
                "data": {
                    "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
                    "status": "idle",
                    "title": "Fix",
                }
            },
        )

    client = CodeClient(GATEWAY, SECRET, transport=httpx.MockTransport(handler))
    out = await client.create_bot_session(
        user_id=USER,
        plan="PRO",
        bot_id=BOT,
        conversation_id=CONV,
        title="Fix",
        prompt="hello",
        idempotency_key="bot-turn:1",
    )
    assert out["id"] == "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
    assert seen["method"] == "POST"
    assert seen["url"] == f"{GATEWAY}{PATH}"
    assert seen["path"] == PATH

    headers = seen["headers"]
    body = seen["body"]
    assert isinstance(body, bytes)
    expected_sig, _ = sign_code_request(
        SECRET,
        headers["x-push-internal-ts"],
        "POST",
        PATH,
        "",
        "internal",
        USER,
        "PRO",
        "bot-turn:1",
        body,
        nonce="",
    )
    assert headers["x-push-code-sig"] == expected_sig
    assert headers["x-push-body-sha256"] == hashlib.sha256(body).hexdigest()
    payload = json.loads(body.decode())
    assert payload["userId"] == USER
    assert payload["botId"] == BOT
