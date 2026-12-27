"""An original with a registration number leaves its masked text behind, on a real Postgres."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.infrastructure import store_evidence
from app.infrastructure.store_evidence import SourceStore

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")
MASKED = "이름 홍길동 900101-1******"


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    try:
        yield DB(pool)
    finally:
        await pool.close()


@pytest.fixture
def bucket(monkeypatch):
    from app.infrastructure import files

    kept: dict[str, bytes] = {}

    async def get(key):
        return kept.get(key)


    async def put(key, data, _content_type):
        kept[key] = data

    async def delete(key):
        kept.pop(key, None)

    monkeypatch.setattr(files, "get_object", get)
    monkeypatch.setattr(store_evidence, "put_object", put)
    monkeypatch.setattr(store_evidence, "delete_object", delete)
    return kept


async def person(db):
    user = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'rrn')", user, str(user))
    return user


async def upload(db, user, key):
    source = uuid4()
    await db.q().execute(
        "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, object_key, page_count, ocr_text) "
        "VALUES ($1, $2, '이력서.pdf', 'application/pdf', 4, 'x', 'db://x', $3, 1, 'old')", source, user, key)
    return source


async def test_every_copy_and_the_bin_hold_the_masked_text_and_the_original_is_gone(db, bucket):
    user = await person(db)
    key = f"sources/{user}/sha256/original"
    bucket[key] = b"%PDF"
    first, copy, binned = [await upload(db, user, key) for _ in range(3)]
    other = await upload(db, user, f"sources/{user}/sha256/other")
    await db.q().execute(
        "INSERT INTO material_bin (user_id, kind, id, deleted_at, snapshot) "
        "SELECT user_id, 'file', id, now(), to_jsonb(s) FROM sources s WHERE id = $1", binned)
    await db.q().execute("DELETE FROM sources WHERE id = $1", binned)

    await SourceStore(db).drop_original(user, first, MASKED, ["RESIDENT_NUMBER"])

    rows = await db.q().fetch("SELECT * FROM sources WHERE id = ANY($1::uuid[])", [first, copy])
    for row in rows:
        assert (row["file_name"], row["mime_type"], row["page_count"], row["ocr_text"], row["original_removed"]) == (
            "이력서.txt", "text/plain", None, None, "RESIDENT_NUMBER")
        assert bucket[row["object_key"]].decode() == MASKED
        assert row["size"] == len(MASKED.encode())
    snapshot = await db.q().fetchrow(
        "SELECT (jsonb_populate_record(NULL::sources, snapshot)).* FROM material_bin WHERE user_id = $1", user)
    assert (snapshot["object_key"], snapshot["file_name"], snapshot["original_removed"]) == (
        rows[0]["object_key"], "이력서.txt", "RESIDENT_NUMBER")
    assert key not in bucket
    assert await db.q().fetchval("SELECT count(*) FROM file_purges WHERE object_key = $1", key) == 1
    assert await db.q().fetchval("SELECT original_removed FROM sources WHERE id = $1", other) is None


async def test_an_original_with_a_file_inside_takes_its_own_reason(db, bucket):
    user = await person(db)
    key = f"sources/{user}/sha256/held"
    bucket[key] = b"%PDF"
    source = await upload(db, user, key)
    await SourceStore(db).drop_original(user, source, "이력서 본문", [])
    row = await db.q().fetchrow("SELECT original_removed, masked_kinds FROM sources WHERE id = $1", source)
    assert (row["original_removed"], row["masked_kinds"]) == ("HOLDS_FILES", None)


async def test_the_original_stays_only_for_an_application_that_was_sent_with_it(db, bucket):
    user = await person(db)
    key = f"sources/{user}/sha256/sent"
    bucket[key] = b"%PDF"
    source, job, application = await upload(db, user, key), uuid4(), uuid4()
    await db.q().execute("INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) VALUES ($1, $2, 'c', 't', 'MANUAL', '')", job, user)
    await db.q().execute(
        "INSERT INTO applications (id, user_id, job_id, company, title) VALUES ($1, $2, $3, 'c', 't')", application, user, job)
    await db.q().execute(
        "INSERT INTO application_files (id, application_id, source_id, file_name, mime_type, size, storage_key, object_key) "
        "VALUES ($1, $2, $3, 'a.pdf', 'application/pdf', 4, 'x', $4)", uuid4(), application, source, key)
    await SourceStore(db).drop_original(user, source, MASKED, ["RESIDENT_NUMBER"])
    assert key in bucket
    assert await db.q().fetchval("SELECT object_key FROM sources WHERE id = $1", source) != key


async def test_the_bot_reads_only_the_masked_text_of_a_word_file_whose_original_was_removed(db, bucket):
    from app.harness.source_text import read_source_text
    from app.infrastructure.doc_render import render_docx
    from app.rag.readers import DOCX

    user = await person(db)
    key = f"sources/{user}/sha256/word"
    bucket[key] = render_docx(["결제 플랫폼 백엔드 개발자입니다. 900101-1234568"])
    source = await upload(db, user, key)
    await db.q().execute(
        "UPDATE sources SET file_name = '이력서.docx', mime_type = $2, ocr_text = NULL WHERE id = $1", source, DOCX)
    original = bucket[key]
    await SourceStore(db).drop_original(user, source, "결제 플랫폼 백엔드 개발자입니다. 900101-1******", ["RESIDENT_NUMBER"])
    found = await read_source_text(db, user, source)
    assert found == {"title": "이력서.txt", "text": "결제 플랫폼 백엔드 개발자입니다. 900101-1******"}
    assert original not in bucket.values()
