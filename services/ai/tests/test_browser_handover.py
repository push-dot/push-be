from __future__ import annotations

import json
from datetime import timedelta
from uuid import uuid4

from app.domain import entities as ent
from app.domain.services.operation import OperationService
from app.harness.personal import site_page, site_submit
from app.harness.personal.site_tools import LiveViewArgs, request_live_view
from app.queue.admin import AdminJobs
from tests import test_cov_svc_fakes as f
from tests.test_browser_gateway import FakeDB, ctx_of
from tests.test_cov_svc_operation import _Locks, _raises

A, B = uuid4(), uuid4()


class _LiveGateway:
    def __init__(self, result):
        self.result = result

    async def live_view(self, ctx):
        return self.result


class _NoBrowser:
    def session_of(self, user_id):
        return None


def _handover_op(user_id, created_at=None):
    now = created_at or f.now()
    return ent.Operation(
        id=uuid4(), user_id=user_id, type=ent.OP_BROWSER_HANDOVER,
        status=ent.OP_NEEDS_INPUT,
        input_request=ent.InputRequest(
            code="HANDOVER",
            message="화면을 넘겨받았어요. 다 끝나면 완료를 눌러 주세요.",
            fields=[ent.InputField(name="done", label="완료", type="BOOLEAN")]),
        created_at=now, updated_at=now)


def _svc(store, db=None, end_handover=None):
    svc = OperationService(db or f.FakeDB(), None, end_handover=end_handover)
    svc.ops = store
    svc.locks = _Locks()
    return svc


async def test_request_live_view_stores_handover_operation(monkeypatch):
    db = FakeDB()
    monkeypatch.setattr(site_page, "BROWSER", _NoBrowser())
    monkeypatch.setattr(
        site_submit, "gateway_for",
        lambda browser: _LiveGateway(
            {"status": "live_view", "url": "https://viewer.example/t", "expires_in": 60}))

    result = await request_live_view(ctx_of(db=db), LiveViewArgs())

    assert result["status"] == "live_view"
    inserts = [params for sql, params in db.executed if "INSERT INTO operations" in sql]
    assert len(inserts) == 1
    saved = inserts[0]
    assert saved[2] == ent.OP_BROWSER_HANDOVER
    assert saved[4] == ent.OP_NEEDS_INPUT
    assert saved[8]["code"] == "HANDOVER"
    assert result["operationId"] == str(saved[0])


async def test_handover_operation_survives_a_new_service_instance():
    db = f.FakeDB()
    store = f.OperationStore()
    op = _handover_op(A)
    await store.create(op)
    first = _svc(store, db)
    assert (await first.get(A, op.id)).input_request.code == "HANDOVER"

    restarted = _svc(store, db)
    got = await restarted.get(A, op.id)
    assert got.status == ent.OP_NEEDS_INPUT
    assert got.input_request.code == "HANDOVER"


async def test_handover_input_is_owner_only():
    store = f.OperationStore()
    op = store.put(_handover_op(A))
    svc = _svc(store)

    await _raises("NOT_FOUND", svc.submit_input(B, op.id, {"done": True}, None))
    assert (await store.get(A, op.id)).status == ent.OP_NEEDS_INPUT


async def test_handover_input_finishes_and_ends_the_handover():
    ended = []

    async def end_handover(user_id):
        ended.append(user_id)

    store = f.OperationStore()
    op = store.put(_handover_op(A))
    svc = _svc(store, end_handover=end_handover)

    out = await svc.submit_input(A, op.id, {"done": True}, None)

    assert out.status == ent.OP_SUCCEEDED
    assert out.input_request is None
    assert ended == [A]
    assert (await store.get(A, op.id)).status == ent.OP_SUCCEEDED

    bad = store.put(_handover_op(A))
    await _raises("VALIDATION_ERROR", svc.submit_input(A, bad.id, {"done": False}, None))
    assert ended == [A]
    assert (await store.get(A, bad.id)).status == ent.OP_NEEDS_INPUT


class _Conn:
    """Records the one statement; applies it to the rows so the result is checkable."""

    def __init__(self, ops, locales=None):
        self.ops = ops
        self.locales = locales or {}
        self.executed = []
        self.other = []

    async def execute(self, sql, *args):
        self.executed.append((sql, args))
        now, korean = args[0], args[1]
        english = args[2] if len(args) > 2 else korean
        expired = 0
        for op in self.ops:
            if (op.type == ent.OP_BROWSER_HANDOVER
                    and op.status == ent.OP_NEEDS_INPUT
                    and op.created_at < now - timedelta(minutes=ent.HANDOVER_MINUTES)):
                op.status = ent.OP_FAILED
                op.input_request = None
                locale = self.locales.get(op.user_id, "")
                chosen = english if isinstance(locale, str) and locale.startswith("en") else korean
                op.error = ent.OperationError(**json.loads(chosen))
                op.updated_at = now
                expired += 1
        return f"UPDATE {expired}"

    def __getattr__(self, name):
        async def forbidden(*args, **kwargs):
            self.other.append(name)
            raise AssertionError(f"unexpected {name} call")
        return forbidden


async def test_expire_handovers_fails_only_old_waiting_ops():
    now = f.now()
    old = _handover_op(A, created_at=now - timedelta(minutes=11))
    fresh = _handover_op(A, created_at=now - timedelta(minutes=5))
    conn = _Conn([old, fresh])

    expired = await AdminJobs(conn).expire_handovers(now)

    assert expired == 1
    assert old.status == ent.OP_FAILED
    assert old.input_request is None
    assert old.error.code == "HANDOVER_EXPIRED"
    assert old.error.retryable is False
    assert old.updated_at == now
    assert fresh.status == ent.OP_NEEDS_INPUT
    assert fresh.error is None
    assert len(conn.executed) == 1
    sql, args = conn.executed[0]
    assert "UPDATE operations" in sql
    assert "type = 'BROWSER_HANDOVER'" in sql
    assert "status = 'NEEDS_INPUT'" in sql
    assert "interval '10 minutes'" in sql
    assert args[0] == now
    assert conn.other == []


async def test_expire_handovers_uses_english_for_an_english_account():
    now = f.now()
    old = _handover_op(A, created_at=now - timedelta(minutes=11))
    conn = _Conn([old], {A: "en"})

    expired = await AdminJobs(conn).expire_handovers(now)

    assert expired == 1
    assert old.error.message == "This timed out. Please start again."
    sql, args = conn.executed[0]
    assert "LIKE 'en%'" in sql
    assert "THEN $3::jsonb" in sql
    assert "ELSE $2::jsonb" in sql
    assert json.loads(args[1])["message"] == "시간이 지나서 멈췄어요. 다시 시작해 주세요."
    assert json.loads(args[2])["message"] == "This timed out. Please start again."
