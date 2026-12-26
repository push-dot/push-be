from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from app.db import unique_violation
from app.domain.entities import IdempotencyRecord, User
from app.infrastructure.store_common import Store, to_model
from app.jsonutil import dump

_USER_COLS = ("id, provider, provider_subject, display_name, locale, plan, "
              "subscription_status, stripe_customer_id, period_ends_at, created_at")


class UserStore(Store):
    async def get(self, id_: UUID) -> User:
        return to_model(User, await self.one(f"SELECT {_USER_COLS} FROM users WHERE id = $1", id_))

    async def upsert_dev_user(self, id_: UUID) -> None:
        await self.q().execute(
            "INSERT INTO users (id, provider, provider_subject, display_name, locale, created_at) "
            "VALUES ($1,'dev','dev','Dev User','ko',now()) ON CONFLICT (id) DO NOTHING", id_)


class SessionStore(Store):
    async def get_user_by_access_token(self, token_hash: str) -> tuple[User, datetime, bool]:
        """User, access-token expiry and whether no server accepted it yet, in one query."""
        row = await self.one(
            "SELECT u.id, u.provider, u.provider_subject, u.display_name, "
            "u.locale, u.plan, u.subscription_status, u.stripe_customer_id, "
            "u.period_ends_at, u.created_at, t.expires_at AS token_expires_at, "
            # True only while the column exists and is empty, so this also works before migration 0202.
            "to_jsonb(t) @> '{\"first_used_at\":null}' AS unused "
            "FROM access_tokens t JOIN users u ON u.id = t.user_id "
            "WHERE t.token_hash = $1",
            token_hash)
        data = dict(row)
        expires = data.pop("token_expires_at")
        unused = bool(data.pop("unused", False))
        return to_model(User, data), expires, unused

    async def mark_first_use(self, token_hash: str) -> bool:
        """Writes the first use. False when another request wrote it or the token ended."""
        row = await self.q().fetchrow(
            "UPDATE access_tokens SET first_used_at = now() "
            "WHERE token_hash = $1 AND first_used_at IS NULL AND expires_at > now() RETURNING id",
            token_hash)
        return row is not None

    async def access_token_alive(self, token_hash: str) -> bool:
        row = await self.one(
            "SELECT expires_at > now() AS alive FROM access_tokens WHERE token_hash = $1", token_hash)
        return bool(row["alive"])


class IdempotencyStore(Store):
    async def insert_pending(self, rec: IdempotencyRecord) -> bool:
        try:
            await self.q().execute(
                "INSERT INTO idempotency_keys (id, user_id, method, path, key, request_hash, "
                "created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
                rec.id, rec.user_id, rec.method, rec.path, rec.key, rec.request_hash,
                rec.created_at)
            return True
        except Exception as err:
            if unique_violation(err):
                return False
            raise

    async def get(self, user_id: UUID, method: str, path: str, key: UUID) -> IdempotencyRecord:
        return to_model(IdempotencyRecord, await self.one(
            "SELECT id, user_id, key, method, path, request_hash, response_status, "
            "response_body, response_headers, created_at FROM idempotency_keys "
            "WHERE user_id = $1 AND method = $2 AND path = $3 AND key = $4",
            user_id, method, path, key))

    async def complete(self, id_: UUID, status: int, body: bytes,
                       headers: list[Any] | None = None) -> None:
        await self.q().execute(
            "UPDATE idempotency_keys SET response_status = $2, response_body = $3, "
            "response_headers = $4 WHERE id = $1",
            id_, status, body, dump(headers) if headers else None)

    async def delete_pending(self, id_: UUID) -> None:
        await self.q().execute(
            "DELETE FROM idempotency_keys WHERE id = $1 AND response_status IS NULL", id_)
