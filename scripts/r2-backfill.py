"""Copy file bytes still kept in Postgres bytea columns to R2, then keep only the object key in the row.

Each row is written with `wrangler r2 object put`, read back, and compared by sha256 before the row changes.
The row update also checks that its bytes are still the ones copied, so a row edited meanwhile is left alone.
Rows that already have an object_key are never touched. Safe to run again.

Usage (from the repo root, signed in to wrangler for the account that owns the buckets):
  DATABASE_URL_FILE=<file with the connection string> \
  uv run --with asyncpg python scripts/r2-backfill.py --files <bucket> --images <bucket> [--apply]
Without --apply it only counts. The connection string is read from the file and never printed.
"""
import argparse
import asyncio
import hashlib
import os
import subprocess
import tempfile
from urllib.parse import quote

import asyncpg

CORE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "services", "core-api")

# table, id columns, bucket kind, key from the row: the same keys core-api files.ts and the AI service write.
TABLES = [
    ("sources", "id, user_id, mime_type", "files", lambda r: f"sources/{r['user_id']}/{r['id']}"),
    ("application_files", "id, application_id, mime_type", "files", lambda r: f"applications/{r['application_id']}/{r['id']}"),
    ("conversation_attachments", "id, conversation_id, mime_type", "files", lambda r: f"attachments/{r['conversation_id']}/{r['id']}"),
    ("workspace_files", "conversation_id, name", "files", lambda r: f"workspace/{r['conversation_id']}/{quote(r['name'])}"),
    ("upload_images", "key, mime_type", "images", lambda r: f"images/{r['key']}"),
]
WHERE = {"workspace_files": "conversation_id = $1 AND name = $2", "upload_images": "key = $1"}


def r2(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["npx", "wrangler", "r2", "object", *args, "--remote"], cwd=CORE_DIR, capture_output=True, timeout=300)


def copy(bucket: str, key: str, content: bytes, mime: str) -> bool:
    with tempfile.NamedTemporaryFile() as f:
        f.write(content)
        f.flush()
        if r2("put", f"{bucket}/{key}", "--file", f.name, "--content-type", mime).returncode != 0:
            return False
    back = r2("get", f"{bucket}/{key}", "--pipe")
    return back.returncode == 0 and hashlib.sha256(back.stdout).digest() == hashlib.sha256(content).digest()


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--files", required=True, help="FILES bucket name")
    ap.add_argument("--images", required=True, help="IMAGES bucket name")
    ap.add_argument("--apply", action="store_true", help="copy and update; without it only count")
    args = ap.parse_args()
    buckets = {"files": args.files, "images": args.images}
    with open(os.environ["DATABASE_URL_FILE"]) as f:
        db = await asyncpg.connect(f.read().strip())
    failed = 0
    try:
        for table, cols, kind, key_of in TABLES:
            pending = "content IS NOT NULL AND object_key IS NULL"
            before = await db.fetchval(f"SELECT count(*) FROM {table} WHERE {pending}")
            done = 0
            if args.apply:
                for row in await db.fetch(f"SELECT {cols} FROM {table} WHERE {pending}"):
                    where = WHERE.get(table, "id = $1")
                    ids = [row[c.strip()] for c in cols.split(",")][: where.count("$")]
                    content = await db.fetchval(f"SELECT content FROM {table} WHERE {where}", *ids)
                    key = key_of(row)
                    mime = (row["mime_type"] if "mime_type" in cols else None) or "application/pdf"
                    if content is None or not copy(buckets[kind], key, bytes(content), mime):
                        failed += 1
                        print(f"{table} {ids}: copy failed, row left as is")
                        continue
                    n = len(ids) + 1
                    changed = await db.execute(
                        f"UPDATE {table} SET object_key = ${n}, content = NULL WHERE {where} AND object_key IS NULL "
                        f"AND sha256(content) = ${n + 1}", *ids, key, hashlib.sha256(bytes(content)).digest())
                    done += changed == "UPDATE 1"
            after = await db.fetchval(f"SELECT count(*) FROM {table} WHERE {pending}")
            print(f"{table}: rows with bytes and no key before={before} copied={done} after={after}")
    finally:
        await db.close()
    if failed:
        raise SystemExit(f"{failed} rows failed; run again")


asyncio.run(main())
