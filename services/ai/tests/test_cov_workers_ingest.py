import json
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest

from app.domain.errors import DomainError
from app.queue.worker import JobFailed
from app.rag.tenant import Tenant
from app.workers.handlers.ingest import make_ingest, reindex_all
from tests.r2_fake import object_key

USER = UUID("33333333-3333-4333-8333-333333333333")
OTHER = UUID("44444444-4444-4444-8444-444444444444")
COMPANY = UUID("77777777-7777-4777-8777-777777777777")
SOURCE = UUID("55555555-5555-4555-8555-555555555555")
POSTING = UUID("66666666-6666-4666-8666-666666666666")


class Query:
    def __init__(self, sources=None, postings=None):
        self.sources = sources or {}
        self.postings = postings or {}
        self.quality_updates = []

    async def fetchrow(self, sql, *args):
        if "FROM sources" in sql:
            hit = self.sources.get(args[0])
            return None if hit is None else {
                "id": args[0], "user_id": hit[0], "mime_type": "text/plain", "file_name": "a.txt",
                "ocr_text": None, "path": "p", "object_key": object_key(hit[1].encode())}
        if "FROM job_postings" in sql:
            if args[0] not in self.postings:
                return None
            return {
                "id": args[0], "company_id": self.postings[args[0]], "title": "Backend", "description": "APIs", "requirements": ["Go"]}
        raise AssertionError(sql)

    async def execute(self, sql, *args):
        if "UPDATE sources SET text_quality" in sql:
            self.quality_updates.append(args)
            return "UPDATE 1"
        raise AssertionError(sql)


class Ingestor:
    def __init__(self, model="BAAI/bge-m3"):
        self.embedder = SimpleNamespace(model=model)
        self.calls = []

    async def ingest_text(self, tenant, source_type, source_id, text):
        self.calls.append((tenant, source_type, source_id, text))
        return 3


class Store:
    """sources_missing pages through `pending` by id like the SQL does."""

    def __init__(self, pending, page=2):
        self.pending = sorted(pending, key=lambda r: r["id"])
        self.page = page
        self.calls = []

    async def sources_missing(self, model, after=None, limit=100):
        self.calls.append((model, after))
        return [r for r in self.pending if after is None or r["id"] > after][:self.page]

    async def evidence_missing(self, model, after=None, limit=100):
        return []

    async def documents_missing(self, model, after=None, limit=100):
        return []

    async def jobs_missing(self, model, after=None, limit=100):
        return []

    async def postings_missing(self, model, after=None, limit=100):
        return []


def ctx(payload, user_id=USER, company_id=None):
    beats = []

    async def heartbeat():
        beats.append(1)

    job = {"id": uuid4(), "user_id": str(user_id) if user_id else None, "payload": payload}
    if company_id is not None:
        job["company_id"] = str(company_id)
    return SimpleNamespace(job=job, heartbeat=heartbeat, beats=beats)


def handler(query=None, ingestor=None, store=None, *, parse_draft=None, config=None):
    ingestor = ingestor or Ingestor()
    return make_ingest(lambda: query or Query(), store, ingestor,
                       parse_draft=parse_draft, config=config), ingestor


class _ProfileQuery(Query):
    def __init__(self, sources, plan="PRO"):
        super().__init__(sources=sources)
        self.plan = plan
        self.writes = []

    async def fetchrow(self, sql, *args):
        if "FROM document_versions" in sql:
            return None
        if "FROM users" in sql:
            return {"plan": self.plan}
        return await super().fetchrow(sql, *args)

    async def execute(self, sql, *args):
        self.writes.append((sql, args))
        if "UPDATE sources SET text_quality" in sql:
            self.quality_updates.append(args)
            return "UPDATE 1"
        return "INSERT 0 1"


async def test_profile_document_payload_writes_a_hub_version_from_the_source_text():
    text = "# 경력\n결제 서버 장애를 줄인 백엔드 엔지니어입니다."
    query = _ProfileQuery({SOURCE: (USER, text)})
    ingest, ingestor = handler(query)
    document_id = UUID("88888888-8888-4888-8888-888888888888")
    out = await ingest(ctx({"sourceId": str(SOURCE), "profileDocumentId": str(document_id)}))
    assert out["documentId"] == str(document_id)
    assert ingestor.calls == []
    version = next((sql, args) for sql, args in query.writes if "document_versions" in sql)
    assert document_id in version[1]
    assert "백엔드" in json.dumps(version[1], ensure_ascii=False, default=str)
    assert query.quality_updates == [(SOURCE, USER, "READABLE")]


async def test_profile_document_payload_writes_headed_sections_from_the_draft():
    text = "한서윤 이력서 본문입니다. 결제 서버 장애를 줄였습니다."
    query = _ProfileQuery({SOURCE: (USER, text)})
    config = object()
    seen = {}

    async def parse_draft(text_arg, *, permit, plan, config):
        seen["text"] = text_arg
        seen["plan"] = plan
        seen["config"] = config
        return {
            "displayName": "한서윤",
            "headline": "백엔드",
            "tenureYears": 5,
            "intro": "결제 서버를 만들어요.",
            "careers": [{
                "company": "모노랩",
                "title": "백엔드",
                "start": "2023.03",
                "end": "현재",
                "description": "결제 시스템",
            }],
            "projects": [{
                "name": "카트메이트",
                "description": "장보기 추천",
                "start": "2025",
                "end": "2025",
            }],
            "skills": ["Kotlin"],
        }

    ingest, _ingestor = handler(query, parse_draft=parse_draft, config=config)
    document_id = UUID("88888888-8888-4888-8888-888888888888")
    await ingest(ctx({"sourceId": str(SOURCE), "profileDocumentId": str(document_id)}))

    assert seen == {"text": text, "plan": "PRO", "config": config}
    version = next((sql, args) for sql, args in query.writes
                   if "document_versions" in sql)
    content = version[1][3]
    blocks = version[1][4]
    headings = [node["content"][0]["text"] for node in content["content"]
                if node["type"] == "heading"]
    assert headings == ["한 줄", "소개", "경력", "프로젝트", "기술"]
    assert blocks[0] == {
        "id": "block-1", "text": "한 줄", "evidenceRefs": [],
        "claimStatus": "UNSUPPORTED",
    }
    assert "모노랩 | 백엔드 | 2023-03-01 |  | 결제 시스템" in json.dumps(
        content, ensure_ascii=False)


async def test_profile_document_payload_fails_unreadable_without_writing_a_version():
    query = _ProfileQuery({SOURCE: (USER, "짧음")})
    ingest, _ingestor = handler(query)
    with pytest.raises(JobFailed) as err:
        await ingest(ctx({
            "sourceId": str(SOURCE),
            "profileDocumentId": "88888888-8888-4888-8888-888888888888",
        }))
    assert err.value.error == {
        "code": "UNREADABLE_SOURCE", "message": "the source has no readable text"}
    assert query.quality_updates == [(SOURCE, USER, "UNREADABLE")]
    assert not any("document_versions" in sql for sql, _args in query.writes)


async def test_profile_document_payload_hides_another_users_source():
    ingest, _ingestor = handler(Query(sources={SOURCE: (OTHER, "secret")}))
    with pytest.raises(JobFailed) as err:
        await ingest(ctx({
            "sourceId": str(SOURCE),
            "profileDocumentId": "88888888-8888-4888-8888-888888888888",
        }))
    assert err.value.error["code"] == "NOT_FOUND"


async def test_source_payload_indexes_owned_source_under_user_and_company():
    text = "이력서 본문입니다. 결제 서버 장애를 줄였습니다."
    ingest, ingestor = handler(Query(sources={SOURCE: (USER, text)}))
    out = await ingest(ctx({"sourceId": str(SOURCE)}, company_id=COMPANY))
    assert out == {"nodes": 3}
    assert ingestor.calls == [(Tenant(user_id=USER, company_id=COMPANY), "source", SOURCE, text)]


async def test_source_payload_unreadable_clears_nodes_and_reports_quality():
    ingest, ingestor = handler(Query(sources={SOURCE: (USER, "짧음")}))
    out = await ingest(ctx({"sourceId": str(SOURCE)}, company_id=COMPANY))
    assert out == {"nodes": 0, "textQuality": "UNREADABLE"}
    assert ingestor.calls == [(Tenant(user_id=USER, company_id=COMPANY), "source", SOURCE, "")]


@pytest.mark.parametrize("sources", [{}, {SOURCE: (OTHER, "secret")}])
async def test_source_payload_hides_missing_or_foreign_source_as_not_found(sources):
    ingest, ingestor = handler(Query(sources=sources))
    with pytest.raises(JobFailed) as err:
        await ingest(ctx({"sourceId": str(SOURCE)}))
    assert err.value.error == {"code": "NOT_FOUND", "message": "resource not found"}
    assert ingestor.calls == []


async def test_company_posting_is_indexed_under_the_company_only():
    ingest, ingestor = handler(Query(postings={POSTING: COMPANY}))
    assert await ingest(ctx({"postingId": str(POSTING)})) == {"nodes": 3}
    tenant, kind, source_id, text = ingestor.calls[0]
    assert tenant == Tenant(company_id=COMPANY, user_id=None)
    assert (kind, source_id, text) == ("posting", POSTING, "Backend\nAPIs\nGo")


async def test_personal_posting_without_company_is_indexed_under_the_requesting_user():
    ingest, ingestor = handler(Query(postings={POSTING: None}))
    await ingest(ctx({"postingId": str(POSTING)}))
    assert ingestor.calls[0][0] == Tenant(user_id=USER)


async def test_missing_posting_is_not_found():
    ingest, ingestor = handler(Query())
    with pytest.raises(JobFailed) as err:
        await ingest(ctx({"postingId": str(POSTING)}))
    assert err.value.error["code"] == "NOT_FOUND"
    assert ingestor.calls == []


@pytest.mark.parametrize("payload", [
    {"sourceId": ""},
    {"url": "https://blog.example.com/post"},
    {"githubRepo": "octo/repo"},
])
async def test_unknown_payload_fails_validation(payload):
    ingest, ingestor = handler()
    with pytest.raises(JobFailed) as err:
        await ingest(ctx(payload))
    assert err.value.error == {"code": "VALIDATION_ERROR", "message": "unknown ingest payload"}
    assert ingestor.calls == []


async def test_reindex_payload_walks_every_page_and_heartbeats_per_source():
    ids = [UUID(int=i) for i in (3, 1, 2)]
    rows = [{"id": i, "user_id": USER if i != ids[0] else OTHER} for i in ids]
    store = Store(rows, page=2)
    query = Query(sources={ids[1]: (USER, "one"), ids[0]: (OTHER, "three")})
    ingest, ingestor = handler(query, Ingestor(model="m2"), store)
    c = ctx({"reindex": True})
    assert await ingest(c) == {"sources": 3}
    assert store.calls == [("m2", None), ("m2", UUID(int=2)), ("m2", UUID(int=3))]
    assert [(t.user_id, sid, text) for t, _, sid, text in ingestor.calls] == [
        (USER, UUID(int=1), "one"), (USER, UUID(int=2), ""), (OTHER, UUID(int=3), "three")]
    assert all(kind == "source" for _, kind, _, _ in ingestor.calls)
    assert len(c.beats) == 3


async def test_reindex_all_with_nothing_missing_returns_zero():
    async def never():
        raise AssertionError("no heartbeat expected")

    store = Store([])
    assert await reindex_all(lambda: Query(), store, Ingestor(), never) == 0
    assert store.calls == [("BAAI/bge-m3", None)]


OCR_TEXT = "한서윤 이력서 본문입니다. 결제 서버 장애를 줄였습니다."


async def test_source_payload_uses_ocr_for_an_image_only_pdf(monkeypatch):
    seen = {}

    async def fake_read(_conn, _source_id):
        return {"user_id": USER, "text": "", "text_quality": "UNREADABLE"}

    async def fake_ocr(_db, user_id, source_id, *, config, plan):
        seen["args"] = (user_id, source_id, config, plan)
        return OCR_TEXT

    monkeypatch.setattr("app.workers.handlers.ingest.read_source", fake_read)
    monkeypatch.setattr("app.workers.handlers.ingest.ensure_ocr_text", fake_ocr)
    query = Query(sources={SOURCE: (USER, "")})
    config = object()
    ingest, ingestor = handler(query, config=config)
    out = await ingest(ctx({"sourceId": str(SOURCE)}))
    assert out == {"nodes": 3}
    assert ingestor.calls[-1][3] == OCR_TEXT
    assert seen["args"] == (USER, SOURCE, config, "FREE")
    assert query.quality_updates == [(SOURCE, USER, "READABLE")]


async def test_source_payload_ocr_quality_failure_keeps_unreadable(monkeypatch):
    async def fake_read(_conn, _source_id):
        return {"user_id": USER, "text": "", "text_quality": "UNREADABLE"}

    async def no_ocr(*_args, **_kwargs):
        return ""

    monkeypatch.setattr("app.workers.handlers.ingest.read_source", fake_read)
    monkeypatch.setattr("app.workers.handlers.ingest.ensure_ocr_text", no_ocr)
    query = Query(sources={SOURCE: (USER, "")})
    ingest, ingestor = handler(query)
    out = await ingest(ctx({"sourceId": str(SOURCE)}))
    assert out == {"nodes": 0, "textQuality": "UNREADABLE"}
    assert ingestor.calls == [
        (Tenant(user_id=USER, company_id=None), "source", SOURCE, "")]
    assert query.quality_updates == [(SOURCE, USER, "UNREADABLE")]


async def test_source_payload_transient_ocr_error_does_not_write_quality(monkeypatch):
    async def fake_read(_conn, _source_id):
        return {"user_id": USER, "text": "", "text_quality": "UNREADABLE"}

    async def transient(*_args, **_kwargs):
        raise TimeoutError("vision provider timeout")

    monkeypatch.setattr("app.workers.handlers.ingest.read_source", fake_read)
    monkeypatch.setattr("app.workers.handlers.ingest.ensure_ocr_text", transient)
    query = Query(sources={SOURCE: (USER, "")})
    ingest, ingestor = handler(query)
    with pytest.raises(TimeoutError):
        await ingest(ctx({"sourceId": str(SOURCE)}))
    assert query.quality_updates == []
    assert ingestor.calls == []


async def test_reindex_backfills_ocr_text(monkeypatch):
    source_id = UUID(int=1)
    store = Store([{"id": source_id, "user_id": USER}])
    query = Query()
    seen = {}

    async def fake_read(_conn, _source_id):
        return {"user_id": USER, "text": "", "text_quality": "UNREADABLE"}

    async def fake_ocr(_db, _user_id, _source_id, *, config, plan):
        seen["config"] = config
        return OCR_TEXT

    monkeypatch.setattr("app.workers.handlers.ingest.read_source", fake_read)
    monkeypatch.setattr("app.workers.handlers.ingest.ensure_ocr_text", fake_ocr)
    config = object()
    ingest, ingestor = handler(query, Ingestor(), store, config=config)
    assert await ingest(ctx({"reindex": True})) == {"sources": 1}
    assert ingestor.calls[0][3] == OCR_TEXT
    assert query.quality_updates == [(source_id, USER, "READABLE")]
    assert seen["config"] is config


async def test_profile_document_uses_ocr_text_for_a_legacy_image_only_source(monkeypatch):
    query = _ProfileQuery({})
    seen = {}

    async def fake_read(_conn, _source_id):
        return {"user_id": USER, "text": "", "text_quality": "UNREADABLE"}

    async def fake_ocr(_db, _user_id, _source_id, *, config, plan):
        seen["plan"] = plan
        return OCR_TEXT

    async def fake_parse(text, *, permit, plan, config):
        seen["text"] = text
        return {
            "displayName": "한서윤",
            "headline": "백엔드",
            "tenureYears": 5,
            "intro": "결제 서버를 만들어요.",
            "careers": [],
            "projects": [],
            "skills": [],
        }

    def fake_draft_to_document(_draft, raw):
        seen["raw"] = raw
        return {"type": "doc", "content": []}, []

    monkeypatch.setattr("app.workers.handlers.ingest.read_source", fake_read)
    monkeypatch.setattr("app.workers.handlers.ingest.ensure_ocr_text", fake_ocr)
    monkeypatch.setattr("app.workers.handlers.ingest.draft_to_document", fake_draft_to_document)
    ingest, _ingestor = handler(query, parse_draft=fake_parse, config=object())
    document_id = UUID("88888888-8888-4888-8888-888888888888")
    await ingest(ctx({"sourceId": str(SOURCE), "profileDocumentId": str(document_id)}))
    assert seen == {"plan": "PRO", "text": OCR_TEXT, "raw": OCR_TEXT}
    assert query.quality_updates == [(SOURCE, USER, "READABLE")]


async def test_profile_document_transient_ocr_error_writes_nothing(monkeypatch):
    query = _ProfileQuery({})

    async def fake_read(_conn, _source_id):
        return {"user_id": USER, "text": "", "text_quality": "UNREADABLE"}

    async def transient(*_args, **_kwargs):
        raise TimeoutError("vision provider timeout")

    monkeypatch.setattr("app.workers.handlers.ingest.read_source", fake_read)
    monkeypatch.setattr("app.workers.handlers.ingest.ensure_ocr_text", transient)
    ingest, _ingestor = handler(query)
    with pytest.raises(TimeoutError):
        await ingest(ctx({
            "sourceId": str(SOURCE),
            "profileDocumentId": "88888888-8888-4888-8888-888888888888",
        }))
    assert query.quality_updates == []
    assert not any("document_versions" in sql for sql, _args in query.writes)


async def _scan_without_consent(*_args, **_kwargs):
    raise DomainError(403, "CONSENT_REQUIRED", "no AI transfer consent")


class AttachmentQuery:
    def __init__(self, row):
        self.row = row

    async def fetchrow(self, sql, *args):
        assert "FROM conversation_attachments" in sql
        return self.row


class Attachments:
    def __init__(self):
        self.dropped = []

    async def drop_original(self, attachment_id, masked):
        self.dropped.append((attachment_id, masked))


def attachment_handler(monkeypatch, query, raw):
    attachments = Attachments()

    async def stored(_row):
        return b"%PDF"

    async def read_raw(_data):
        if isinstance(raw, Exception):
            raise raw
        return raw

    monkeypatch.setattr("app.workers.handlers.ingest.stored_bytes", stored)
    monkeypatch.setattr("app.workers.handlers.ingest.read_pdf_raw", read_raw)
    monkeypatch.setattr("app.workers.handlers.ingest.AttachmentStore", lambda _db: attachments)
    ingest, _ingestor = handler(query)
    return ingest, attachments


async def test_attachment_payload_drops_the_original_when_the_pdf_has_a_number(monkeypatch):
    attachment_id = uuid4()
    ingest, attachments = attachment_handler(
        monkeypatch, AttachmentQuery({"mime_type": "application/pdf", "object_key": "k"}),
        "주민 900101-1234567")
    assert await ingest(ctx({"attachmentId": str(attachment_id)})) == {"checked": True}
    assert attachments.dropped == [(attachment_id, "주민 900101-1******")]


async def test_attachment_payload_without_a_number_keeps_the_file(monkeypatch):
    ingest, attachments = attachment_handler(
        monkeypatch, AttachmentQuery({"mime_type": "application/pdf", "object_key": "k"}),
        "번호 없는 이력서")
    assert await ingest(ctx({"attachmentId": str(uuid4())})) == {"checked": True}
    assert attachments.dropped == []


async def test_attachment_payload_drops_the_original_when_a_file_is_inside(monkeypatch):
    async def holds(_data):
        return True

    attachment_id = uuid4()
    ingest, attachments = attachment_handler(
        monkeypatch, AttachmentQuery({"mime_type": "application/pdf", "object_key": "k"}), "번호 없는 이력서")
    monkeypatch.setattr("app.workers.handlers.ingest.pdf_holds_files", holds)
    assert await ingest(ctx({"attachmentId": str(attachment_id)})) == {"checked": True}
    assert attachments.dropped == [(attachment_id, "번호 없는 이력서")]


async def test_source_payload_drops_an_original_with_a_file_inside(monkeypatch):
    dropped = []

    async def fake_read(_conn, _source_id):
        return {"user_id": USER, "text": "이력서 본문", "text_quality": "READABLE", "holds_files": True, "kinds": []}

    class Sources:
        def __init__(self, _db):
            pass

        async def drop_original(self, *args):
            dropped.append(args)

        async def set_text_quality(self, *args):
            pass

    monkeypatch.setattr("app.workers.handlers.ingest.read_source", fake_read)
    monkeypatch.setattr("app.workers.handlers.ingest.SourceStore", Sources)
    ingest, _ingestor = handler(Query(sources={SOURCE: (USER, "")}))
    await ingest(ctx({"sourceId": str(SOURCE)}))
    assert dropped == [(USER, SOURCE, "이력서 본문", [])]


async def test_an_unreadable_attachment_pdf_is_not_checked(monkeypatch):
    ingest, attachments = attachment_handler(
        monkeypatch, AttachmentQuery({"mime_type": "application/pdf", "object_key": "k"}),
        ValueError("broken pdf"))
    assert await ingest(ctx({"attachmentId": str(uuid4())})) == {"checked": False}
    assert attachments.dropped == []


async def test_a_scan_without_consent_keeps_the_file_and_says_why(monkeypatch):
    async def fake_read(_conn, _source_id):
        return {"user_id": USER, "text": "", "text_quality": "UNREADABLE"}

    monkeypatch.setattr("app.workers.handlers.ingest.read_source", fake_read)
    monkeypatch.setattr("app.workers.handlers.ingest.ensure_ocr_text", _scan_without_consent)
    query = Query(sources={SOURCE: (USER, "")})
    ingest, _ingestor = handler(query)
    assert await ingest(ctx({"sourceId": str(SOURCE)})) == {
        "nodes": 0, "textQuality": "UNREADABLE", "reason": "CONSENT_REQUIRED"}
    assert query.quality_updates == [(SOURCE, USER, "UNREADABLE")]

    store = Store([{"id": SOURCE, "user_id": USER}])
    ingest, _ingestor = handler(Query(), Ingestor(), store)
    assert await ingest(ctx({"reindex": True})) == {"sources": 1}

    ingest, _ingestor = handler(_ProfileQuery({}))
    with pytest.raises(JobFailed) as err:
        await ingest(ctx({
            "sourceId": str(SOURCE),
            "profileDocumentId": "88888888-8888-4888-8888-888888888888"}))
    assert err.value.error["code"] == "CONSENT_REQUIRED"
