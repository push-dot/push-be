from __future__ import annotations

import json
from uuid import uuid4

import httpx
import pytest

from app.domain import entities as ent
from app.domain.errors import DomainError
from app.harness.core_client import CoreClient
from tests import test_cov_svc_document as docs
from tests import test_cov_svc_evidence as evs

A = docs.A


def _core(status=202):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(status, json={"data": {"jobId": str(uuid4())}})

    return CoreClient("http://core.test", "secret", httpx.MockTransport(handler)), seen


def _asked(seen):
    return [(r.method, r.url.path, r.headers["x-push-act-as"], json.loads(r.content)) for r in seen]


async def test_imported_evidence_asks_core_to_ingest_it():
    s = evs._svc()
    s.core, seen = _core()
    op = await s.import_(A, None, "Led 3 engineers", None, "", "TEXT", "CAREER", "Lead")
    [ev] = op.result.value["evidence"]
    assert _asked(seen) == [("POST", "/api/v1/internal/ingest", str(A), {"evidenceId": str(ev["id"])})]


async def test_an_import_waiting_for_input_asks_nothing():
    s = evs._svc()
    s.core, seen = _core()
    op = await s.import_(A, None, "", None, "", "TEXT", "NOT_A_KIND", "")
    assert op.status == ent.OP_NEEDS_INPUT and seen == []


@pytest.mark.parametrize("status", [500, 404])
async def test_a_failed_ingest_request_does_not_fail_the_import(status, caplog):
    s = evs._svc()
    s.core, seen = _core(status)
    op = await s.import_(A, None, "Led 3 engineers", None, "", "TEXT", "CAREER", "Lead")
    assert op.status == ent.OP_SUCCEEDED and len(seen) == 1
    [ev] = op.result.value["evidence"]
    assert (await s.evidence.get(A, ev["id"])).title == "Lead"
    assert "ingest request failed" in caplog.text


async def test_a_saved_document_version_asks_core_to_ingest_the_document():
    s = docs._svc()
    s.core, seen = _core()
    d = docs._doc(s)
    await s.create_version(A, d.id, 1, docs._content("Team player"), [ent.Block(id="b1", text="Team player")], "save")
    assert _asked(seen) == [("POST", "/api/v1/internal/ingest", str(A), {"documentId": str(d.id)})]


async def test_a_rejected_document_version_asks_nothing():
    s = docs._svc()
    s.core, seen = _core()
    d = docs._doc(s)
    with pytest.raises(DomainError):
        await s.create_version(A, d.id, 7, docs._content(), [], "")
    assert seen == []


async def test_a_generated_document_asks_core_to_ingest_it():
    s = docs._svc()
    s.core, seen = _core()
    app = s.applications.put(docs.f.application(A))
    d = docs._doc(s, app_id=app.id)
    e = s.evidence.put(docs.f.evidence(A, text="short"))
    await docs._approve(s, ent.APPROVAL_EVIDENCE_USE, app.id, e.id)
    op = await s.generate(A, d.id, 1, [e.id], None, None, None)
    assert op.status == ent.OP_SUCCEEDED
    assert _asked(seen) == [("POST", "/api/v1/internal/ingest", str(A), {"documentId": str(d.id)})]


async def test_evidence_completed_through_operation_input_asks_core_to_ingest_it():
    from tests import test_cov_svc_operation as ops
    s = ops._svc()
    s.evidence.core, seen = _core()
    op = await ops._pending_import(s)
    assert seen == []
    out = await s.submit_input(ops.A, op.id, {"kind": "CAREER", "title": "X"}, None)
    [ev] = out.result.value["evidence"]
    assert _asked(seen) == [("POST", "/api/v1/internal/ingest", str(ops.A), {"evidenceId": str(ev["id"])})]
