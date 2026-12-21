"""POST /api/v1/me/tasks/{id}/status on a migrated Postgres.

CI test-db sets BILLING_PG_URL; elsewhere these tests skip.
"""

from __future__ import annotations

import os
from datetime import UTC, datetime
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError

from app.api.errors import domain_error_handler, validation_error_handler
from app.api.routers import tasks
from app.domain import entities as ent
from app.domain.errors import DomainError

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")

NOW = datetime.now(UTC)


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    try:
        yield DB(pool)
    finally:
        await pool.close()


def client(db, user: UUID) -> httpx.AsyncClient:
    app = FastAPI()
    app.add_exception_handler(DomainError, domain_error_handler)
    app.add_exception_handler(RequestValidationError, validation_error_handler)
    app.include_router(tasks.router, prefix="/api/v1")

    class AsUser:
        def __init__(self, inner):
            self.inner = inner

        async def __call__(self, scope, receive, send):
            if scope["type"] == "http":
                scope.setdefault("state", {})["user"] = ent.User(
                    id=user, display_name="Ada", created_at=NOW
                )
            await self.inner(scope, receive, send)

    app.add_middleware(AsUser)
    app.state.db = db
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


async def person(db) -> UUID:
    user = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'test', $2, 'tasks')",
        user,
        str(user),
    )
    await db.q().execute(
        "INSERT INTO user_consents (user_id, reference_data, ai_transfer_at, ai_transfer_version) "
        "VALUES ($1, true, now(), '1.0')",
        user,
    )
    return user


async def insert_task(db, user: UUID, *, status: str = "done", revision: int = 1) -> UUID:
    task = uuid4()
    await db.q().execute(
        "INSERT INTO bot_tasks (id, user_id, title, status, revision) "
        "VALUES ($1, $2, '할 일', $3, $4)",
        task,
        user,
        status,
        revision,
    )
    return task


async def delete_task(db, task: UUID) -> None:
    await db.q().execute("DELETE FROM bot_tasks WHERE id = $1", task)


async def test_reopen_route_returns_camel_case_task(db):
    user = await person(db)
    task = await insert_task(db, user)
    try:
        http = client(db, user)
        response = await http.post(
            f"/api/v1/me/tasks/{task}/status",
            json={"status": "open", "expectedRevision": 1},
        )
        assert response.status_code == 200
        body = response.json()["data"]
        assert body["task"]["status"] == "open"
        assert body["task"]["revision"] == 2
        assert body["unchanged"] is False
        assert body["task"]["waitingSince"] is None
        assert "user_id" not in body["task"]
        assert set(body["task"]) == {
            "id",
            "title",
            "status",
            "revision",
            "botId",
            "conversationId",
            "applicationId",
            "dueAt",
            "waitingSince",
            "createdAt",
            "updatedAt",
        }
    finally:
        await delete_task(db, task)


async def test_repeat_same_status_is_unchanged(db):
    user = await person(db)
    task = await insert_task(db, user)
    try:
        http = client(db, user)
        payload = {"status": "open", "expectedRevision": 1}
        first = await http.post(f"/api/v1/me/tasks/{task}/status", json=payload)
        assert first.status_code == 200
        assert first.json()["data"]["unchanged"] is False
        second = await http.post(f"/api/v1/me/tasks/{task}/status", json=payload)
        assert second.status_code == 200
        body = second.json()["data"]
        assert body["unchanged"] is True
        assert body["task"]["status"] == "open"
        assert body["task"]["revision"] == 2
    finally:
        await delete_task(db, task)


async def test_status_outside_the_enum_is_rejected(db):
    user = await person(db)
    task = await insert_task(db, user)
    try:
        http = client(db, user)
        response = await http.post(
            f"/api/v1/me/tasks/{task}/status",
            json={"status": "waiting", "expectedRevision": 2},
        )
        assert response.status_code == 400
        assert response.json()["error"]["code"] == "VALIDATION_ERROR"
    finally:
        await delete_task(db, task)


async def test_stale_revision_on_a_real_change_conflicts(db):
    user = await person(db)
    task = await insert_task(db, user)
    try:
        http = client(db, user)
        opened = await http.post(
            f"/api/v1/me/tasks/{task}/status",
            json={"status": "open", "expectedRevision": 1},
        )
        assert opened.status_code == 200
        response = await http.post(
            f"/api/v1/me/tasks/{task}/status",
            json={"status": "done", "expectedRevision": 1},
        )
        assert response.status_code == 409
        error = response.json()["error"]
        assert error["code"] == "REVISION_CONFLICT"
        assert error["details"]["currentRevision"] == 2
    finally:
        await delete_task(db, task)


async def test_unknown_task_is_not_found(db):
    user = await person(db)
    http = client(db, user)
    response = await http.post(
        f"/api/v1/me/tasks/{uuid4()}/status",
        json={"status": "open", "expectedRevision": 1},
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "NOT_FOUND"
