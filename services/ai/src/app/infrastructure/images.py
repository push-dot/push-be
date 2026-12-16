"""Uploaded images. `upload_images` rows are written by push-be-core: newer ones keep their bytes in
R2 (object_key), older ones in Postgres (content). R2 images are read through core's public image
route on CORE_ORIGIN, so this service needs no key for the images bucket. Files under
STORAGE_DIR/images are the pre-migration copies."""

from __future__ import annotations

import os

import httpx


def image_dir(storage_dir: str) -> str:
    return os.path.join(storage_dir, "images")


async def image_bytes(db, key: str) -> bytes | None:
    if not _safe_key(key):
        return None
    row = await db.q().fetchrow("SELECT content, object_key FROM upload_images WHERE key = $1", key)
    if row is None:
        return None
    if row["content"] is not None:
        return bytes(row["content"])
    if not row["object_key"]:
        return None
    return await _from_core(key)


async def _from_core(key: str, transport: httpx.AsyncBaseTransport | None = None) -> bytes | None:
    origin = os.environ.get("CORE_ORIGIN", "").strip().rstrip("/")
    if not origin:
        return None
    async with httpx.AsyncClient(timeout=30, transport=transport) as client:
        res = await client.get(f"{origin}/api/v1/uploads/images/{key}")
    return res.content if res.status_code == 200 else None


def media_type(key: str) -> str:
    if key.endswith(".png"):
        return "image/png"
    if key.endswith(".webp"):
        return "image/webp"
    if key.endswith(".heic"):
        return "image/heic"
    return "image/jpeg"


def _safe_key(key: str) -> bool:
    if not key or "/" in key or "\\" in key or ".." in key:
        return False
    stem, dot, ext = key.rpartition(".")
    return bool(dot) and len(stem) == 32 and all(c in "0123456789abcdef" for c in stem) and ext in {"jpg", "png", "webp", "heic"}
