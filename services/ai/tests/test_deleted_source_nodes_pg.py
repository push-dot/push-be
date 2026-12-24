"""A source deleted while it is read keeps no search entries, on a migrated Postgres.

CI test-db sets BILLING_PG_URL; elsewhere these tests skip.
"""

import os
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.db import migrations_dir, run_migrations
from app.rag.pipeline import Ingestor
from app.rag.store import RagNodeStore, vector_literal
from app.workers.handlers.ingest import make_ingest

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")

MODEL = "deleted-source-test-model"
VECTOR = [1.0] + [0.0] * 1023


class Embedder:
    model = MODEL

    async def embed(self, texts):
        return [VECTOR for _ in texts]


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    try:
        yield DB(pool)
    finally:
        await pool.close()


async def seed_user(db) -> object:
    user = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'a')",
        user,
        str(user),
    )
    return user


async def seed_source(db, user, origin=None) -> object:
    source = uuid4()
    await db.q().execute(
        "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, ocr_text) "
        "VALUES ($1, $2, 'a.txt', 'text/plain', 1, 'x', 'db://x', 'STORED', $3)",
        source,
        user,
        "결제 서버를 만들고 운영하면서 응답 시간을 절반으로 줄였어요. " * 5,
    )
    if origin:
        await db.q().execute("UPDATE sources SET origin = $1 WHERE id = $2", origin, source)
    return source


async def nodes(db, source_id) -> int:
    return await db.q().fetchval(
        "SELECT count(*) FROM rag_nodes WHERE source_type = 'source' AND source_id = $1", source_id
    )


async def ingest_source(db, user, source, embedder):
    store = RagNodeStore(db)

    async def beat():
        return None

    handle = make_ingest(db.q, store, Ingestor(store, embedder))
    job = {"id": uuid4(), "user_id": user, "company_id": None, "payload": {"sourceId": str(source)}}
    return await handle(SimpleNamespace(job=job, heartbeat=beat))


def deleting_embedder(db, sql, *args):
    class DeletingEmbedder(Embedder):
        async def embed(self, texts):
            await db.q().execute(sql, *args)
            return await super().embed(texts)

    return DeletingEmbedder()


async def test_a_source_deleted_while_it_is_embedded_keeps_no_nodes(db):
    user = await seed_user(db)
    source = await seed_source(db, user)
    await ingest_source(db, user, source, deleting_embedder(db, "DELETE FROM sources WHERE id = $1", source))
    assert await nodes(db, source) == 0


@pytest.mark.parametrize("origin", ["NOTION", "GOOGLE_DRIVE"])
async def test_a_source_disconnected_while_it_is_embedded_keeps_no_nodes(db, origin):
    user = await seed_user(db)
    source = await seed_source(db, user, origin)
    # The delete of core-api deleteImportedSources.
    embedder = deleting_embedder(db, "DELETE FROM sources WHERE user_id = $1 AND origin = $2", user, origin)
    await ingest_source(db, user, source, embedder)
    assert await nodes(db, source) == 0


async def test_a_live_source_keeps_its_nodes(db):
    user = await seed_user(db)
    source = await seed_source(db, user)
    await ingest_source(db, user, source, Embedder())
    assert await nodes(db, source) >= 1


async def test_the_migration_removes_only_entries_without_a_source(db):
    user = await seed_user(db)
    live = await seed_source(db, user)
    entries = [("source", uuid4()), ("source", live), ("document", uuid4())]
    for kind, source in entries:
        await db.q().execute(
            "INSERT INTO rag_nodes (id, user_id, source_type, source_id, seq, text, embedding, embedding_model) "
            "VALUES ($1, $2, $3, $4, 0, 't', $5::vector, $6)",
            uuid4(),
            user,
            kind,
            source,
            vector_literal(VECTOR),
            MODEL,
        )
    await db.q().execute((migrations_dir() / "0186_source_nodes_cleanup.sql").read_text())
    kept = [
        await db.q().fetchval("SELECT count(*) FROM rag_nodes WHERE source_id = $1", source)
        for _, source in entries
    ]
    assert kept == [0, 1, 1]


async def test_a_notice_of_a_migration_is_printed(db, tmp_path, capsys):
    name = f"9999_notice_{uuid4().hex}.sql"
    (tmp_path / name).write_text("DO $$ BEGIN RAISE NOTICE 'notice from a migration'; END $$;")
    try:
        await run_migrations(db.pool, str(tmp_path))
    finally:
        await db.q().execute("DELETE FROM schema_migrations WHERE name = $1", name)
    assert "notice from a migration" in capsys.readouterr().out
