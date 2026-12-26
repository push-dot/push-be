import asyncio
import logging
import os
import re

from redis.asyncio import Redis

from app.observability import init_observability, shutdown_observability
from app.queue.dispatcher import Dispatcher
from app.queue.pg_jobs import PgJobs
from app.queue.streams import StreamQueue

ADMIN_TOKEN_NAME = re.compile(r"[a-z0-9-]{1,32}")


def parse_admin_tokens(raw: str) -> dict[str, str]:
    """ADMIN_TOKENS is name:token,name:token. Bad entries are skipped, never logged."""
    tokens = {}
    for number, entry in enumerate(raw.split(","), 1):
        entry = entry.strip()
        if not entry:
            continue
        name, sep, token = entry.partition(":")
        if not sep or not ADMIN_TOKEN_NAME.fullmatch(name) or len(token) < 32:
            logging.warning(
                "ADMIN_TOKENS entry %d skipped: want name:token, name [a-z0-9-]{1,32}, "
                "token at least 32 characters", number)
            continue
        tokens[token] = name
    return tokens


async def open_db() -> PgJobs:
    import asyncpg

    from app.db import _init_conn
    conn = await asyncpg.connect(os.environ["DATABASE_URL"])
    await _init_conn(conn)
    return PgJobs(conn)


async def main() -> None:
    import httpx

    from app.queue.alerts import alerts_from_env
    from app.queue.done_notices import core_from_env
    from app.queue.notices import resend_batch
    from app.workers.handlers.notify import expo_push, remember_tickets

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    init_observability("dispatcher", fastapi=False)
    redis = Redis.from_url(os.environ["REDIS_URL"], decode_responses=True)
    client = httpx.AsyncClient(timeout=10)
    expo_token = os.environ.get("EXPO_ACCESS_TOKEN", "").strip()
    resend_key = os.environ.get("RESEND_API_KEY", "").strip()
    mail_from = os.environ.get("MAIL_FROM", "").strip()
    admin_tokens = parse_admin_tokens(os.environ.get("ADMIN_TOKENS", ""))
    legacy_token = os.environ.get("ADMIN_TOKEN", "")
    if legacy_token:
        admin_tokens.setdefault(legacy_token, "owner")
    dispatcher = Dispatcher(
        StreamQueue(redis), open_db, os.environ.get("DISPATCH_SECRET", ""),
        admin_tokens=admin_tokens, alerts=alerts_from_env(client),
        # The notify worker reads the receipts and drops the tokens that are gone.
        push=expo_push(expo_token, client, remember=remember_tickets(redis)),
        mail=resend_batch(client, resend_key, mail_from) if resend_key and mail_from else None,
        client=client, core=core_from_env())
    try:
        await dispatcher.run_forever()
    finally:
        await client.aclose()
        await redis.aclose()
        shutdown_observability()


if __name__ == "__main__":
    asyncio.run(main())
