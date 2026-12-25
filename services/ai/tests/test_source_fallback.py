from __future__ import annotations

from uuid import UUID

import pytest

import app.harness.personal.tools as personal
from app.domain.errors import DomainError
from app.harness import binding
from app.harness.personal import document_tools, tool_args
from app.harness.personal.resume import tools as resume_tools
from app.harness.tools import ToolContext
from tests.r2_fake import object_key

USER = "88888888-8888-4888-8888-888888888888"
SOURCE = "13131313-1313-4313-8313-131313131313"
CONV = "77777777-7777-4777-8777-777777777777"
TEXT = "결제 플랫폼 백엔드 개발자입니다. 주문 API를 만들었습니다."


class _Db:
    def __init__(self, row):
        self.row = row

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        if "FROM sources" in sql:
            return self.row
        return None

    async def fetch(self, _sql, *args):
        return []


def _row(text: str) -> dict:
    return {"file_name": "resume.txt", "mime_type": "text/plain", "unread": None,
            "object_key": object_key(text.encode())}


def _ctx(db, inputs=None) -> ToolContext:
    return ToolContext(
        user_id=USER,
        company_id=None,
        conversation_id=CONV,
        job_id="job-1",
        tool_call_id="call-1",
        db=db,
        core=None,
        inputs=inputs or {},
    )


async def test_get_document_reads_a_source_when_it_is_not_a_document():
    token = binding.bound_services.set(None)
    try:
        out = await document_tools._get_document(
            _ctx(_Db(_row(TEXT))), tool_args.DocumentId(document_id=UUID(SOURCE))
        )
    finally:
        binding.bound_services.reset(token)
    assert out == {"id": SOURCE, "title": "resume.txt", "text": TEXT}


async def test_get_document_tells_the_model_an_unreadable_source():
    token = binding.bound_services.set(None)
    try:
        with pytest.raises(DomainError) as caught:
            await document_tools._get_document(
                _ctx(_Db(_row("짧음"))), tool_args.DocumentId(document_id=UUID(SOURCE))
            )
    finally:
        binding.bound_services.reset(token)
    assert caught.value.code == "UNREADABLE_SOURCE"


async def test_read_sources_opens_a_source_id():
    out = await personal._read_sources(
        _ctx(_Db(_row(TEXT))), tool_args.SourcesArgs(question="q", document_ids=[UUID(SOURCE)])
    )
    assert out["unread"] == []
    assert out["sources"] == [{"source": f"source:{SOURCE}", "text": TEXT}]


async def test_read_sources_reports_an_unreadable_source():
    out = await personal._read_sources(
        _ctx(_Db(_row("짧음"))), tool_args.SourcesArgs(question="q", document_ids=[UUID(SOURCE)])
    )
    assert out["sources"] == []
    assert out["unread"] == [{"documentId": SOURCE, "error": "UNREADABLE_SOURCE"}]


async def test_fit_document_reads_a_source_document_id():
    text = await resume_tools._fit_document(
        _ctx(_Db(_row(TEXT)), {"documentId": SOURCE}), resume_tools.FitArgs()
    )
    assert text == TEXT


async def test_fit_document_raises_unreadable_source():
    with pytest.raises(DomainError) as caught:
        await resume_tools._fit_document(
            _ctx(_Db(_row("짧음")), {"documentId": SOURCE}), resume_tools.FitArgs()
        )
    assert caught.value.code == "UNREADABLE_SOURCE"
