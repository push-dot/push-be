import asyncio
import logging
import os

from redis.asyncio import Redis

from app.observability import init_observability, shutdown_observability
from app.queue.dispatcher import Dispatcher, PgJobs
from app.queue.streams import StreamQueue


async def open_db():
    import asyncpg

    from app.db import _init_conn
    conn = await asyncpg.connect(os.environ["DATABASE_URL"])
    await _init_conn(conn)
    return PgJobs(conn)


async def main() -> None:
    import httpx

    from app.queue.alerts import alerts_from_env
    from app.queue.notices import resend_batch
    from app.workers.handlers.notify import expo_push, remember_tickets

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    init_observability("dispatcher", fastapi=False)
    redis = Redis.from_url(os.environ["REDIS_URL"], decode_responses=True)
    client = httpx.AsyncClient(timeout=10)
    expo_token = os.environ.get("EXPO_ACCESS_TOKEN", "").strip()
    resend_key = os.environ.get("RESEND_API_KEY", "").strip()
    mail_from = os.environ.get("MAIL_FROM", "").strip()
    dispatcher = Dispatcher(
        StreamQueue(redis), open_db, os.environ.get("DISPATCH_SECRET", ""),
        admin_token=os.environ.get("ADMIN_TOKEN", ""), alerts=alerts_from_env(client),
        # The notify worker reads the receipts and drops the tokens that are gone.
        push=expo_push(expo_token, client, remember=remember_tickets(redis)),
        mail=resend_batch(client, resend_key, mail_from) if resend_key and mail_from else None,
        client=client)
    try:
        await dispatcher.run_forever()
    finally:
        await client.aclose()
        await redis.aclose()
        shutdown_observability()


if __name__ == "__main__":
    asyncio.run(main())
