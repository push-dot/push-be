from __future__ import annotations

import json
import logging
import os
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any, cast
from uuid import uuid4

import httpx

from app.queue.config import ALERT_PREFIX, BALANCE_KEY, QUEUE_GROUPS, SERVER_ERRORS_KEY

if TYPE_CHECKING:
    from redis.asyncio import Redis

    from app.queue.dispatcher import DispatchStats
    from app.queue.streams import StreamQueue

logger = logging.getLogger(__name__)

DEBOUNCE = timedelta(minutes=30)
# A condition that is renamed or removed is never evaluated again, so its key must expire on its own.
ALERT_TTL = timedelta(hours=24)
WAIT_LIMIT_S = 120
DEAD_WINDOW = timedelta(minutes=10)
SERVER_ERROR_WINDOW = timedelta(minutes=10)
SERVER_ERROR_LIMIT = 5
# Money left at OpenRouter: told once a day while it stays low.
BALANCE_LIMITS_USD = (10, 5)
KEY_LIMIT_RATIO = 0.8
# Core reports every hour; three missed reports count as a failed check.
BALANCE_SILENCE = timedelta(hours=3)
REPEAT = {name: timedelta(hours=24) for name in (
    *(f"ai_balance_{usd}" for usd in BALANCE_LIMITS_USD), "ai_balance_unread", "ai_key_limit", "ai_key_unread",
    "alert_discord_failed", "alert_mail_failed")}
DB_LIMIT_BYTES = 1 << 30
DB_ALERT_RATIO = 0.8
RED = 0xE74C3C
GREEN = 0x2ECC71


async def redis_conditions(queue: StreamQueue, now: datetime) -> dict[str, tuple[bool, str]]:
    waits = {name: (await queue.stream_stats(name, group, now))["oldestAgeSec"]
             for name, group in QUEUE_GROUPS.items()}
    worst = max(waits, key=cast("Any", waits.get))
    dead = await queue.dead_since(now - DEAD_WINDOW)
    refused = [str(key).split(":")[2] async for key in queue.redis.scan_iter(match="circuit:provider:*:failures")]
    since = (now - SERVER_ERROR_WINDOW).timestamp()
    errors = int(await queue.redis.zcount(SERVER_ERRORS_KEY, since, "+inf"))
    return {
        "queue_wait": (waits[worst] > WAIT_LIMIT_S, f"{worst} {waits[worst]}s"),
        "dead_recent": (dead > 0, f"{dead} dead in 10 min"),
        # The worker records only 401 and 402 answers there, and the key lives two minutes (queue/circuit.py).
        "provider_refused": (bool(refused), f"AI provider answered 401 or 402: {', '.join(sorted(refused)) or 'none'}"),
        "server_errors": (errors >= SERVER_ERROR_LIMIT, f"{errors} answers with 5xx in 10 min"),
        **await balance_conditions(queue.redis, now),
    }


async def record_balance(redis: Redis, now: datetime, usd: float | None, error: str = "") -> None:
    logger.info(json.dumps({"event": "ai_balance", "usd": usd, "error": error}))
    await redis.set(BALANCE_KEY, json.dumps({"at": now.isoformat(), "usd": usd, "error": error}))


async def balance_conditions(redis: Redis, now: datetime) -> dict[str, tuple[bool, str]]:
    """The credit left at OpenRouter as core last reported it. A failed reading changes no low-balance alert."""
    raw = await redis.get(BALANCE_KEY)
    if raw is None:
        # First start: the three hours count from now.
        await redis.set(BALANCE_KEY, json.dumps({"at": now.isoformat(), "usd": None, "error": ""}), nx=True)
        return {}
    last = json.loads(raw)
    silent = now - datetime.fromisoformat(last["at"]) > BALANCE_SILENCE
    error = "no report from core for 3 hours" if silent else last["error"]
    out = {"ai_balance_unread": (bool(error), f"the balance at OpenRouter could not be read: {error or 'read again'}")}
    if not error and last["usd"] is not None:
        out |= {f"ai_balance_{usd}": (last["usd"] < usd, f"{last['usd']:.2f} USD left at OpenRouter")
                for usd in BALANCE_LIMITS_USD}
    return out


async def record_server_error(redis: Redis, now: datetime) -> None:
    moment = now.timestamp()
    await redis.zadd(SERVER_ERRORS_KEY, {f"{moment}:{uuid4().hex}": moment})
    await redis.zremrangebyscore(SERVER_ERRORS_KEY, "-inf", moment - SERVER_ERROR_WINDOW.total_seconds())
    await redis.expire(SERVER_ERRORS_KEY, int(SERVER_ERROR_WINDOW.total_seconds()))


async def provider_conditions(client: httpx.AsyncClient, key: str, base_url: str) -> dict[str, tuple[bool, str]]:
    """How much of this key's own limit is used. An answer other than 200 is a failed check, not a recovery."""
    out = {}
    try:
        resp = await client.get(base_url.rstrip("/") + "/key", headers={"authorization": f"Bearer {key}"})
        error = "" if resp.status_code == 200 else f"OpenRouter answered {resp.status_code}"
        data = {} if error else resp.json()["data"]
        if data.get("limit"):
            used = 1 - float(data["limit_remaining"]) / float(data["limit"])
            out["ai_key_limit"] = (used >= KEY_LIMIT_RATIO, f"{used:.0%} of the key limit used")
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as err:
        error = type(err).__name__
    if error:
        logger.warning("provider key check failed: %s", error)
    out["ai_key_unread"] = (bool(error), f"the limit of the AI key could not be read: {error or 'read again'}")
    return out


def db_conditions(stats: DispatchStats, neon: dict[str, int], billing_alerts: int) -> dict[str, tuple[bool, str]]:
    limit = int(os.environ.get("NEON_STORAGE_LIMIT_BYTES", "") or DB_LIMIT_BYTES)
    size = neon["dbSizeBytes"]
    return {
        "heartbeat_lost": (stats.requeued > 0, f"{stats.requeued} running jobs lost their worker"),
        "db_size": (size >= limit * DB_ALERT_RATIO, f"{size} of {limit} bytes"),
        "billing_alert": (billing_alerts > 0,
                          f"{billing_alerts} open rows in billing_alerts "
                          "(set resolved_at once handled)"),
    }


REPORT_KINDS = {"post": "글", "comment": "댓글", "user": "사람", "message": "AI 답변", "offer": "제안"}


def report_conditions(reports: list[tuple[str, str]]) -> dict[str, tuple[str, list[str]]]:
    """The one line about open reports: how many of which kind, and their ids so each is told once."""
    counts = {kind: sum(1 for found, _ in reports if found == kind) for kind in REPORT_KINDS}
    kinds = ", ".join(f"{REPORT_KINDS[kind]} {count}" for kind, count in counts.items() if count)
    return {"new_reports": (f"신고 {len(reports)}건 ({kinds})", [report_id for _, report_id in reports])}


class Alerts:
    def __init__(self, client: httpx.AsyncClient, *, discord_url: str, resend_key: str,
                 email_from: str, email_to: str):
        self.client = client
        self.discord_url = discord_url
        self.resend_key = resend_key
        self.email_from = email_from
        self.email_to = email_to
        self.active: dict[str, datetime] = {}
        self.told: set[str] = set()
        # Channel -> why its last message was refused, "" when it arrived.
        self.channels: dict[str, str] = {}

    async def evaluate(self, conditions: dict[str, tuple[bool, str]], now: datetime, *, redis: Redis | None = None) -> None:
        """With `redis`, the firing state lives in `alert:<name>` keys, so a restart keeps the
        debounce and still sends the recovery; without it, in memory."""
        for name, (firing, detail) in conditions.items():
            await self._step(name, firing, detail, now, redis)
        # What a channel refused just now goes out over the other one.
        for channel, error in list(self.channels.items()):
            await self._step(f"alert_{channel}_failed", bool(error), f"alerts by {channel} do not arrive: {error or 'arrive again'}",
                             now, redis)

    async def announce(self, conditions: dict[str, tuple[str, list[str]]], now: datetime, *, redis: Redis | None = None) -> None:
        """Events, not states: sends when an id is new, never repeats and never says it recovered."""
        for name, (detail, ids) in conditions.items():
            if not ids:
                continue
            if redis is None:
                fresh: Any = set(ids) - self.told
                self.told |= fresh
            else:
                key = ALERT_PREFIX + name
                new = [report_id for report_id in ids if await redis.sadd(key, report_id)]
                fresh = len(new)
                await redis.expire(key, ALERT_TTL * 2)
            if not fresh or any((await self.send(name, detail, now, recovered=False)).values()):
                continue
            # No channel took it: not told yet, so the next pass tries again.
            if redis is None:
                self.told -= fresh
            else:
                await redis.srem(key, *new)

    async def _step(self, name: str, firing: bool, detail: str, now: datetime, redis: Redis | None) -> None:
        last = await self._last(redis, name)
        if firing and (last is None or now - last >= REPEAT.get(name, DEBOUNCE)):
            await self.send(name, detail, now, recovered=False)
            await self._remember(redis, name, now)
        elif firing and redis is not None:
            await redis.expire(ALERT_PREFIX + name, ALERT_TTL)
        elif not firing and last is not None:
            await self.send(name, detail, now, recovered=True)
            await self._forget(redis, name)

    async def _last(self, redis: Redis | None, name: str) -> datetime | None:
        if redis is None:
            return self.active.get(name)
        raw = await redis.get(ALERT_PREFIX + name)
        if raw is None:
            return None
        return datetime.fromisoformat(raw.decode() if isinstance(raw, bytes) else raw)

    async def _remember(self, redis: Redis | None, name: str, now: datetime) -> None:
        self.active[name] = now
        if redis is not None:
            await redis.set(ALERT_PREFIX + name, now.isoformat(), ex=ALERT_TTL)

    async def _forget(self, redis: Redis | None, name: str) -> None:
        self.active.pop(name, None)
        if redis is not None:
            await redis.delete(ALERT_PREFIX + name)

    async def send(self, name: str, detail: str, now: datetime, *, recovered: bool) -> dict[str, bool]:
        """Every channel gets every alert, so a broken one shows at the next alert and not when it is the last one left."""
        return await self._deliver(("[복구] " if recovered else "[경보] ") + name, name, detail, now, recovered)

    async def send_test(self, now: datetime) -> dict[str, bool]:
        """One message to each channel, so an operator sees that both arrive."""
        return await self._deliver(
            "[테스트] alert_test", "alert_test", "운영 알림이 도착하는지 확인하는 테스트예요. 조치할 것은 없어요.", now, True)

    async def _deliver(self, title: str, name: str, detail: str, now: datetime, good: bool) -> dict[str, bool]:
        answers: dict[str, tuple[bool, int | None]] = {}
        if self.discord_url:
            answers["discord"] = await self._post("discord", self.discord_url, {"embeds": [{
                "title": title,
                "description": name,
                "color": GREEN if good else RED,
                "fields": [{"name": "값", "value": detail}],
                "timestamp": now.isoformat(),
            }]})
        if self.resend_key and self.email_to:
            answers["mail"] = await self._post("mail", "https://api.resend.com/emails", {
                "from": self.email_from, "to": [self.email_to], "subject": title,
                "text": f"{title}\n{detail}\n{now.isoformat()}",
            }, headers={"authorization": "Bearer " + self.resend_key})
        # What the operator reads in the log: no text of the notice, no address and no answer.
        line: dict[str, Any] = {"event": "alert.sent", "alert": name, "recovered": good and name != "alert_test"}
        for channel in ("discord", "mail"):
            answer = answers.get(channel)
            line[channel] = "off" if answer is None else "sent" if answer[0] else "failed"
            if answer is not None and not answer[0]:
                line[f"{channel}Status"] = answer[1]
        logger.info(json.dumps(line))
        return {channel: line[channel] == "sent" for channel in ("discord", "mail")}

    async def _post(self, channel: str, url: str, body: dict[str, Any], headers: dict[str, str] | None = None) -> tuple[bool, int | None]:
        """Whether the channel took it, and the number of its answer."""
        status = None
        try:
            resp = await self.client.post(url, headers=headers, json=body)
            status = resp.status_code
            error = "" if resp.is_success else f"answered {status}"
        except httpx.HTTPError as err:
            error = type(err).__name__
        self.channels[channel] = error
        if error:
            logger.warning("operator alert by %s failed: %s", channel, error)
        return not error, status


def alerts_from_env(client: httpx.AsyncClient) -> Alerts | None:
    discord = os.environ.get("DISCORD_ALERT_WEBHOOK_URL", "").strip()
    to = os.environ.get("ALERT_EMAIL_TO", "").strip()
    if not discord and not to:
        return None
    return Alerts(
        client, discord_url=discord, resend_key=os.environ.get("RESEND_API_KEY", "").strip(),
        email_from=os.environ.get("ALERT_EMAIL_FROM", "").strip() or "Push alerts <alerts@push.devcyjoon.tech>",
        email_to=to)
