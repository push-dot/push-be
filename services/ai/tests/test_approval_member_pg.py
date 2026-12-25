"""Approvals and operations of a company conversation follow the membership, on a migrated Postgres.

CI test-db sets BILLING_PG_URL; elsewhere these tests skip.
"""

import os
from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI

from app.api.errors import domain_error_handler
from app.api.routers import approvals, operations
from app.db import ConflictError, NotFoundError
from app.domain import entities as ent
from app.domain.errors import DomainError
from app.domain.services.approval import ApprovalService
from app.domain.services.operation import OperationService
from app.harness.personal.upcoming import active_work_lines
from app.infrastructure.store_operations import ApprovalStore

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")

NOW = datetime.now(UTC)


@pytest.fixture
async def world():
    """A member and their rows: in a company conversation, in a personal one and in none."""
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    db = DB(pool)
    run = db.q().execute
    user, company, other = uuid4(), uuid4(), uuid4()
    await run(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'test', $2, 'a')",
        user,
        str(user),
    )
    for cid in (company, other):
        await run("INSERT INTO companies (id, name) VALUES ($1, 'c')", cid)
    w = SimpleNamespace(db=db, user=user, company=company, other=other, rows={})

    async def join(cid):
        await run(
            "INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'MEMBER')",
            cid,
            user,
        )

    async def leave(cid):
        await run("DELETE FROM company_members WHERE company_id = $1 AND user_id = $2", cid, user)

    w.join, w.leave = join, leave
    await join(company)
    for name, cid in (("company", company), ("personal", None), ("none", "none")):
        conversation = None if cid == "none" else uuid4()
        approval, operation = uuid4(), uuid4()
        if conversation:
            await run(
                "INSERT INTO conversations (id, user_id, title, company_id) "
                "VALUES ($1, $2, 't', $3)",
                conversation,
                user,
                cid,
            )
        await run(
            "INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, "
            "conversation_id) VALUES ($1, $2, 'APPLICATION_SUBMIT', $3, 'h', 'PENDING', $4)",
            approval,
            user,
            approval,
            conversation,
        )
        await run(
            "INSERT INTO operations "
            "(id, user_id, type, status, input_request, created_at, updated_at) "
            "VALUES ($1, $2, 'BROWSER_HANDOVER', 'NEEDS_INPUT', $3::jsonb, $4, $4)",
            operation,
            user,
            {"code": "HANDOVER", "message": "m", "fields": []},
            NOW,
        )
        if conversation:
            await run(
                "INSERT INTO messages (id, user_id, conversation_id, role, text, operation_id) "
                "VALUES ($1, $2, $3, 'ASSISTANT', 'x', $4)",
                uuid4(),
                user,
                conversation,
                operation,
            )
        w.rows[name] = SimpleNamespace(approval=approval, operation=operation)

    app = FastAPI()
    app.add_exception_handler(DomainError, domain_error_handler)
    app.include_router(approvals.router, prefix="/api/v1")
    app.include_router(operations.router, prefix="/api/v1")
    app.state.deps = SimpleNamespace(
        approvals=ApprovalService(db), operations=OperationService(db, None)
    )

    async def as_user(scope, receive, send):
        if scope["type"] == "http":
            scope.setdefault("state", {})["user"] = ent.User(
                id=user, display_name="a", created_at=NOW
            )
        await app(scope, receive, send)

    w.http = httpx.AsyncClient(
        transport=httpx.ASGITransport(app=as_user), base_url="http://test/api/v1"
    )
    try:
        yield w
    finally:
        await w.http.aclose()
        await run("DELETE FROM users WHERE id = $1", user)
        await run("DELETE FROM companies WHERE id = ANY($1::uuid[])", [company, other])
        await pool.close()


async def listed(w) -> set[str]:
    return {a["id"] for a in (await w.http.get("/approvals")).json()["data"]}


def approval_ids(w, *names) -> set[str]:
    return {str(w.rows[name].approval) for name in names}


async def statuses(w, name) -> list[int]:
    """The reads of one approval and its operation."""
    row = w.rows[name]
    return [
        (await w.http.get(f"/approvals/{row.approval}")).status_code,
        (await w.http.get(f"/operations/{row.operation}")).status_code,
        (await w.http.get(f"/operations/{row.operation}/events")).status_code,
    ]


async def test_a_member_reads_lists_and_decides(world):
    assert await listed(world) == approval_ids(world, "company", "personal", "none")
    for name in ("company", "personal", "none"):
        assert await statuses(world, name) == [200, 200, 200]
    row = world.rows["company"]
    decided = await world.http.post(
        f"/approvals/{row.approval}/decision", json={"expectedRevision": 1, "decision": "APPROVED"}
    )
    assert decided.status_code == 200
    done = await world.http.post(
        f"/operations/{row.operation}/input", json={"fields": {"done": True}}
    )
    assert done.status_code == 200
    assert (await world.http.post(f"/operations/{row.operation}/cancel")).status_code == 200


@pytest.mark.parametrize("joins_other", [False, True])
async def test_the_company_rows_are_closed_without_membership_and_open_again_with_it(
    world, joins_other
):
    await world.leave(world.company)
    if joins_other:
        await world.join(world.other)
    row = world.rows["company"]
    assert await listed(world) == approval_ids(world, "personal", "none")
    assert await statuses(world, "company") == [404, 404, 404]
    decision = {"expectedRevision": 1, "decision": "APPROVED"}
    assert (
        await world.http.post(f"/approvals/{row.approval}/decision", json=decision)
    ).status_code == 404
    done = await world.http.post(
        f"/operations/{row.operation}/input", json={"fields": {"done": True}}
    )
    assert done.status_code == 404
    assert (await world.http.post(f"/operations/{row.operation}/cancel")).status_code == 404
    for name in ("personal", "none"):
        assert await statuses(world, name) == [200, 200, 200]

    if joins_other:
        await world.leave(world.other)
    await world.join(world.company)
    assert await listed(world) == approval_ids(world, "company", "personal", "none")
    assert await statuses(world, "company") == [200, 200, 200]


async def test_the_store_finds_and_updates_a_company_approval_for_a_member_only(world):
    store = ApprovalStore(world.db)
    target = world.rows["company"].approval

    async def find():
        return await store.find_active(world.user, "APPLICATION_SUBMIT", None, target, NOW)

    approval = await find()
    await world.leave(world.company)
    with pytest.raises(NotFoundError):
        await find()
    approval.status = "DENIED"
    with pytest.raises(ConflictError):
        await store.update(approval, approval.revision)
    status = await world.db.q().fetchval("SELECT status FROM approvals WHERE id = $1", target)
    assert status == "PENDING"


async def test_the_personal_context_names_cards_of_personal_conversations_only(world):
    for name in ("company", "personal"):
        await world.db.q().execute(
            "UPDATE approvals SET title = $2 WHERE id = $1", world.rows[name].approval, name
        )
    context = await active_work_lines(world.db, world.user)
    assert "대기 카드: personal" in context
    assert "대기 카드: company" not in context
