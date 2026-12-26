from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from collections import Counter
from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import TYPE_CHECKING, Any
from urllib.parse import quote
from uuid import UUID

import httpx

from app.framework.log_event import PUSH_REFUSED, PUSH_UNDELIVERED, log_event
from app.framework.trace import current_trace_id, trace_headers

if TYPE_CHECKING:
    from app.queue.worker import JobContext

EXPO_PUSH = "https://exp.host/--/api/v2/push/send"
EXPO_RECEIPTS = "https://exp.host/--/api/v2/push/getReceipts"
RECEIPTS_KEY = "expo:receipts"
# Expo has receipts about 15 minutes after the send and keeps them for a day.
RECEIPT_AFTER = 15 * 60
RECEIPT_KEEP = 24 * 60 * 60
RECEIPT_BATCH = 1000
# user_devices.app. Each app is an Expo project of its own.
APPS = ("push", "push-bot")

logger = logging.getLogger(__name__)


class ExpoUnavailable(Exception):
    """Expo could not take the push now; the job retries."""


def dead_tokens(messages: list[dict[str, Any]], tickets: object) -> list[str]:
    """Expo answers one ticket per message, in order. DeviceNotRegistered means the app is gone
    from that device, so its token will never take a push again."""
    if not isinstance(tickets, list):
        return []
    return [
        message["to"] for message, ticket in zip(messages, tickets, strict=False)
        if isinstance(ticket, dict) and ticket.get("status") == "error"
        and (ticket.get("details") or {}).get("error") == "DeviceNotRegistered"]


def refusal_codes(tickets: object) -> Counter[str]:
    """How many tickets or receipts Expo refused, by its error code. Never its message: that names the token."""
    codes: Counter[str] = Counter()
    for ticket in tickets if isinstance(tickets, list) else ():
        if isinstance(ticket, dict) and ticket.get("status") == "error":
            code = (ticket.get("details") or {}).get("error")
            codes[code if isinstance(code, str) and re.fullmatch(r"[A-Za-z]{1,40}", code) else "unknown"] += 1
    return codes


def _log_refused(event: str, app: str, codes: Counter[str]) -> None:
    for code in codes.elements():
        # trace_id=None keeps the trace id out: log_event drops a None field and adds none itself.
        log_event(event, level=logging.WARNING, logger=logger, code=code, app=app, trace_id=None)


def ticket_ids(messages: list[dict[str, Any]], tickets: object, app: str) -> list[tuple[str, str, str]]:
    if not isinstance(tickets, list):
        return []
    return [
        (ticket["id"], message["to"], app)
        for message, ticket in zip(messages, tickets, strict=False)
        if isinstance(ticket, dict) and ticket.get("status") == "ok" and isinstance(ticket.get("id"), str)]


def remember_tickets(redis: Any) -> Callable[[list[tuple[str, str, str]]], Awaitable[None]]:
    async def remember(tickets: list[tuple[str, str, str]]) -> None:
        now = time.time()
        await redis.zadd(RECEIPTS_KEY, {
            f"{ticket}|{now}|{to}|{app}": now for ticket, to, app in tickets})
    return remember


def _ticket(member: str, score: float) -> tuple[str, float, str, str]:
    """(ticket id, send time, token, app).
    The score is when the ticket is next due; the send time is in the member.
    A member from before the send time was kept there ("ticket|token") was scored by its send time."""
    ticket, _, rest = member.partition("|")
    head, _, app = rest.rpartition("|")
    if head and app in APPS:
        rest = head
    else:
        app = "unknown"
    sent, _, to = rest.partition("|")
    try:
        return ticket, float(sent), to, app
    except ValueError:
        return ticket, score, rest, app


def _auth(token: str) -> dict[str, str]:
    """Expo needs the access token only when the account turns on enhanced push security (off for cyjoon)."""
    return {"authorization": "Bearer " + token} if token else {}


async def check_receipts(token: str, client: httpx.AsyncClient, redis: Any,
                         prune: Callable[[list[str]], Awaitable[object]], now: float | None = None) -> int:
    """A token can be gone only in the later receipt, not in the ticket. Returns the tokens pruned."""
    now = time.time() if now is None else now
    rows = await redis.zrangebyscore(
        RECEIPTS_KEY, "-inf", now - RECEIPT_AFTER, start=0, num=RECEIPT_BATCH, withscores=True)
    due = {member: _ticket(member, score) for member, score in rows}
    expired = [member for member, (_, sent, _, _) in due.items() if sent < now - RECEIPT_KEEP]
    if expired:
        await redis.zrem(RECEIPTS_KEY, *expired)
    due = {member: parts for member, parts in due.items() if member not in expired}
    if not due:
        return 0
    tokens = {ticket: to for ticket, _, to, _ in due.values()}
    apps = {ticket: app for ticket, _, _, app in due.values()}
    try:
        res = await client.post(EXPO_RECEIPTS, json={"ids": list(tokens)}, headers={
            **_auth(token), "accept": "application/json", **trace_headers()})
        receipts = res.json().get("data") if res.status_code == 200 else None
    except (httpx.HTTPError, ValueError, AttributeError) as exc:
        logger.warning("expo receipts not read: %s", type(exc).__name__)
        return 0
    if not isinstance(receipts, dict):
        logger.warning("expo receipts rejected: %s", res.status_code)
        return 0
    dead = sorted({
        tokens[ticket] for ticket, receipt in receipts.items()
        if ticket in tokens and isinstance(receipt, dict) and receipt.get("status") == "error"
        and (receipt.get("details") or {}).get("error") == "DeviceNotRegistered"})
    for ticket, receipt in receipts.items():
        if ticket in apps:
            _log_refused(PUSH_UNDELIVERED, apps[ticket], refusal_codes([receipt]))
    if dead:
        await prune(dead)
    await redis.zrem(RECEIPTS_KEY, *due)
    # A ticket Expo has no receipt for yet goes to the back, due again in 15 minutes, so a backlog of them cannot
    # hold newer tickets out of the batch. It is dropped once its send time is a day old.
    waiting = {f"{ticket}|{sent}|{to}" + (f"|{app}" if app in APPS else ""): now
               for ticket, sent, to, app in due.values() if ticket not in receipts}
    if waiting:
        await redis.zadd(RECEIPTS_KEY, waiting)
    return len(dead)


async def receipt_loop(token: str, client: httpx.AsyncClient, redis: Any, prune: Callable[[list[str]], Awaitable[object]], every: float = 300) -> None:
    while True:
        try:
            await check_receipts(token, client, redis, prune)
        except Exception:
            logger.exception("expo receipt check failed")
        await asyncio.sleep(every)


def expo_push(token: str, client: httpx.AsyncClient,
              prune: Callable[[list[str]], Awaitable[object]] | None = None,
              remember: Callable[[list[tuple[str, str, str]]], Awaitable[object]] | None = None) -> Callable[..., Awaitable[int]]:
    async def push(messages: list[dict[str, Any]], refused: Counter[str] | None = None) -> int:
        """Returns how many Expo took; adds the error codes of the others to `refused`. `app` of a message says which
        app the device has: Expo refuses a whole request that mixes projects, so each app gets its own request."""
        refused = Counter() if refused is None else refused
        by_app: dict[str, list[dict[str, Any]]] = {app: [] for app in APPS}
        for message in messages:
            app = message.get("app")
            if app in by_app:
                by_app[app].append({key: value for key, value in message.items() if key != "app"})
            else:
                refused["unknown_app"] += 1
        if unknown := refused["unknown_app"]:
            logger.warning("expo push: %d devices skipped, their app is unknown", unknown)
        taken = 0
        down: list[tuple[str, int, ExpoUnavailable]] = []
        groups = {app: group for app, group in by_app.items() if group}
        for app, group in groups.items():
            try:
                taken += await send(group, refused, app)
            except ExpoUnavailable as err:
                down.append((app, len(group), err))
        if down and len(down) == len(groups):
            raise down[0][2]
        # The other app has its push, and a retry of the job would send that one again.
        for app, count, _ in down:
            refused["unavailable"] += count
            _log_refused(PUSH_REFUSED, app, Counter(unavailable=count))
        return taken

    async def send(messages: list[dict[str, Any]], refused: Counter[str], app: str) -> int:
        trace_id = current_trace_id()
        if trace_id:
            logger.info(json.dumps(
                {"event": "expo.push", "trace_id": trace_id, "messages": len(messages)},
                ensure_ascii=False,
            ))
        try:
            res = await client.post(
                EXPO_PUSH,
                json=messages,
                headers={
                    **_auth(token),
                    "accept": "application/json",
                    **trace_headers(),
                },
            )
            tickets = res.json().get("data") if res.status_code == 200 else None
        except httpx.HTTPError as err:
            raise ExpoUnavailable(type(err).__name__) from err
        except (ValueError, AttributeError):
            refused["unreadable_answer"] += len(messages)
            _log_refused(PUSH_REFUSED, app, Counter(unreadable_answer=len(messages)))
            return 0
        if res.status_code == 429 or res.status_code >= 500:
            raise ExpoUnavailable(str(res.status_code))
        if res.status_code != 200:
            code = f"http_{res.status_code}"
            refused[code] += len(messages)
            _log_refused(PUSH_REFUSED, app, Counter({code: len(messages)}))
            return 0
        dead = dead_tokens(messages, tickets)
        if dead and prune is not None:
            try:
                await prune(dead)
            except Exception:
                logger.exception("dead push token cleanup failed")
        pending = ticket_ids(messages, tickets, app)
        if pending and remember is not None:
            try:
                await remember(pending)
            except Exception:
                logger.exception("expo ticket save failed")
        codes = refusal_codes(tickets)
        failed = codes.total()
        if failed:
            refused.update(codes)
            _log_refused(PUSH_REFUSED, app, codes)
        return len(messages) - failed
    return push


# Keep in step with services/core-api/src/push/notifier.ts: same table, same tests.
def navigate_of(target: dict[str, Any]) -> str | None:
    """push-bot is an Exact iOS app: no app code runs when a push arrives, and a tap opens
    only data.navigate. The path is the app screen itself, so Exact quiet_push_when_shown
    can hide a push for the screen in use."""
    kind, target_id = target.get("kind"), target.get("id")
    if not isinstance(kind, str) or not kind:
        return None
    if isinstance(target_id, str) and target_id:
        if kind == "code_session":
            return f"/code/{quote(target_id, safe='')}"
        if kind == "bot":
            return f"/bots/{quote(target_id, safe='')}"
    target_id = target_id if isinstance(target_id, str) else ""
    return f"/notification/{quote(kind, safe='')}/{quote(target_id, safe='')}"


def data_for(app: object, target: dict[str, Any]) -> dict[str, Any]:
    navigate = navigate_of(target) if app == "push-bot" else None
    return {**target, "navigate": navigate} if navigate else target


def prune_devices(query: Callable[[], Any]) -> Callable[[list[str]], Awaitable[None]]:
    async def prune(tokens: list[str]) -> None:
        await query().execute("DELETE FROM user_devices WHERE token = ANY($1::text[])", tokens)
    return prune


def make_notify(query: Callable[[], Any], push: Callable[..., Awaitable[int]]) -> Callable[[JobContext], Awaitable[dict[str, Any]]]:
    async def notify(ctx: JobContext) -> dict[str, Any]:
        payload = ctx.job["payload"]
        note_id = UUID(payload["notificationId"])
        user_id = UUID(payload["userId"])
        title = payload["title"]
        body = payload.get("body") or ""
        push_body = body if payload.get("pushBody") is None else payload.get("pushBody") or ""
        target = payload.get("target") or {}
        raw_conversation = payload.get("conversationId")
        conversation_id = UUID(raw_conversation) if raw_conversation else None
        # Jobs queued before this field existed carry no source; AI_DONE is the Bot kind.
        source = payload.get("source") or ("bot" if payload["kind"] == "AI_DONE" else "push")
        comment_id = target.get("commentId") if payload["kind"] == "COMMENT" else None
        if comment_id and not await query().fetchval(
                "SELECT 1 FROM post_comments WHERE id = $1 AND deleted_at IS NULL "
                "AND (user_id = $2 OR hidden_at IS NULL OR hidden_until <= now())", UUID(comment_id), user_id):
            return {"notificationId": str(note_id), "pushed": 0}
        # A post hidden after this job was queued: only its author still reads it.
        if payload["kind"] == "COMMENT" and target.get("kind") == "post" and await query().fetchval(
                "SELECT 1 FROM posts WHERE id = $1 AND user_id <> $2 AND hidden_at IS NOT NULL "
                "AND (hidden_until IS NULL OR hidden_until > now())", UUID(target["id"]), user_id):
            return {"notificationId": str(note_id), "pushed": 0}
        # A block made after this job was queued stops it: no row, no push.
        actor = payload.get("actorId")
        if actor and await query().fetchval(
                "SELECT 1 FROM user_blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)",
                user_id, UUID(actor)):
            return {"notificationId": str(note_id), "pushed": 0}
        try:
            inserted = await query().fetchval(
                "INSERT INTO notifications (id, user_id, type, title, body, target, read_at, created_at, conversation_id, source) "
                "VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8, $9) ON CONFLICT (id) DO NOTHING RETURNING id",
                note_id, user_id, payload["kind"], title, body, target,
                datetime.fromisoformat(payload["createdAt"].replace("Z", "+00:00")),
                conversation_id, source)
        except Exception as err:
            if getattr(err, "sqlstate", None) != "23503":
                raise
            return {"notificationId": str(note_id), "pushed": 0}
        if inserted is None:
            pushed_at = await query().fetchval(
                "SELECT pushed_at FROM notifications WHERE id = $1", note_id)
            if pushed_at is not None:
                return {"notificationId": str(note_id), "pushed": 0}
        # No push during the 30-day deletion grace period.
        rows = await query().fetch(
            "SELECT d.token, d.app FROM user_devices d JOIN users u ON u.id = d.user_id "
            "WHERE d.user_id = $1 AND u.deletion_requested_at IS NULL AND ($2 = 'bot' OR d.app = 'push') "
            "AND ($3::text IS NULL OR d.app = $3)", user_id, source, payload.get("app"))
        messages = [
            {"app": row.get("app"), "to": row["token"], "title": title, "body": push_body,
             "data": data_for(row.get("app"), target)}
            for row in rows]
        refused: Counter[str] = Counter()
        pushed = await push(messages, refused) if messages else 0
        if pushed:
            await query().execute(
                "UPDATE notifications SET pushed_at = now() WHERE id = $1 AND pushed_at IS NULL", note_id)
        return {"notificationId": str(note_id), "pushed": pushed, **({"refused": dict(refused)} if refused else {})}
    return notify
