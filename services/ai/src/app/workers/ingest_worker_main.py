import asyncio
import os

INGEST_QUEUES = ["q:ingest"]


async def main() -> None:
    import logging

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    import httpx
    from redis.asyncio import Redis

    from app.config import check_config, load_config
    from app.db import DB, create_pool
    from app.embedding.factory import get_embedder
    from app.infrastructure.store_chat_jobs import ChatJobStore, QueueJobs
    from app.observability import init_observability, shutdown_observability
    from app.queue.circuit import ProviderCircuit, managed_probe
    from app.queue.streams import StreamQueue
    from app.queue.worker import REDIS_SOCKET_TIMEOUT_S, Worker
    from app.rag.pipeline import Ingestor
    from app.rag.store import RagNodeStore
    from app.workers.handlers.ingest import make_ingest
    from app.workers.shutdown import stop_on_signals

    init_observability("ingest-worker", fastapi=False)
    config = load_config()
    check_config(config)
    pool = await create_pool(os.environ["DATABASE_URL"])
    db = DB(pool)
    redis = Redis.from_url(
        os.environ["REDIS_URL"],
        decode_responses=True,
        socket_timeout=REDIS_SOCKET_TIMEOUT_S,
        socket_connect_timeout=5,
    )
    client = httpx.AsyncClient(timeout=120)
    store = RagNodeStore(db)
    # No embedding cache here: bulk ingest vectors would evict TTL'd queue locks
    # under Redis volatile-lru. Query-time caching stays on the API path.
    ingestor = Ingestor(store, get_embedder(client))
    worker = Worker(
        StreamQueue(redis),
        QueueJobs(ChatJobStore(db)),
        os.environ.get("QUEUE_GROUP", "ingest"),
        os.environ.get("QUEUE_CONSUMER", "ingest-worker"),
        INGEST_QUEUES,
        {"ingest": make_ingest(db.q, store, ingestor, config=config)},
        int(os.environ.get("QUEUE_CONCURRENCY", "2")),
        min_idle_ms=600_000,
        circuit=ProviderCircuit(redis, db=db),
        probe=managed_probe(config),
    )
    stop_on_signals(worker.stop)
    try:
        await worker.run_forever()
    finally:
        await client.aclose()
        await redis.aclose()
        await pool.close()
        shutdown_observability()


if __name__ == "__main__":
    asyncio.run(main())
