"""GET /admin/doctor: every dependency at once, names and ok/fail/skipped only.

No exception text, URL, key or DSN goes into the answer: a failure logs its class name.
"""

from __future__ import annotations

import asyncio
import logging
import os
from typing import TYPE_CHECKING, Any

import httpx

from app.infrastructure import files

if TYPE_CHECKING:
    from app.queue.dispatcher import Dispatcher

logger = logging.getLogger(__name__)

TIMEOUT_S = 3


async def check_db(dispatcher: Dispatcher) -> str:
    db = await dispatcher.open_db()
    try:
        await db.conn.fetchval("SELECT 1")
    finally:
        await db.close()
    return "ok"


async def check_queue(dispatcher: Dispatcher) -> str:
    await dispatcher.queue.redis.ping()
    return "ok"


async def check_mail(client: httpx.AsyncClient) -> str:
    key = os.environ.get("RESEND_API_KEY", "").strip()
    if not key:
        return "skipped"
    res = await client.get("https://api.resend.com/domains",
                           headers={"Authorization": f"Bearer {key}"})
    return "ok" if res.status_code == 200 else "fail"


async def check_sms(client: httpx.AsyncClient) -> str:
    host = os.environ.get("DISPATCH_HOST", "").strip()
    if not host:
        return "skipped"
    res = await client.get(f"https://{host}/sms-api/healthz")
    return "ok" if res.status_code == 200 else "fail"


async def check_r2() -> str:
    if not files.configured():
        return "skipped"
    await files._request("HEAD", "")
    return "ok"


async def check_model(client: httpx.AsyncClient) -> str:
    key = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if not key:
        return "skipped"
    res = await client.get("https://openrouter.ai/api/v1/key",
                           headers={"Authorization": f"Bearer {key}"})
    return "ok" if res.status_code == 200 else "fail"


async def run_doctor(dispatcher: Dispatcher, client: httpx.AsyncClient | None) -> dict[str, Any]:
    if client is None:
        async with httpx.AsyncClient(timeout=TIMEOUT_S) as owned:
            return await run_doctor(dispatcher, owned)
    calls = {
        "db": lambda: check_db(dispatcher),
        "queue": lambda: check_queue(dispatcher),
        "mail": lambda: check_mail(client),
        "sms": lambda: check_sms(client),
        "r2": check_r2,
        "model": lambda: check_model(client),
    }

    async def run(name: str) -> str:
        try:
            return await asyncio.wait_for(calls[name](), TIMEOUT_S)
        except Exception as err:
            logger.warning("doctor %s failed: %s", name, type(err).__name__)
            return "fail"

    names = list(calls)
    results = await asyncio.gather(*(run(name) for name in names))
    return {"checks": dict(zip(names, results, strict=True)),
            "ok": all(state != "fail" for state in results)}
