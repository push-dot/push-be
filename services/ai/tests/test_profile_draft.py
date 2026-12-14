from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import UUID

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.errors import domain_error_handler
from app.api.routers.evidence import router
from app.db import NotFoundError
from app.domain import entities as ent
from app.domain.content import validate_document_content
from app.domain.errors import DomainError
from app.domain.profile_draft import draft_to_document, parse_profile_draft
from app.domain.services.evidence import EvidenceService

USER_ID = UUID("00000000-0000-4000-8000-0000000000aa")
OTHER_ID = UUID("00000000-0000-4000-8000-0000000000ff")
SOURCE_ID = UUID("00000000-0000-4000-8000-0000000000c1")
NOW = datetime(2026, 3, 3, tzinfo=timezone.utc)

FIXTURE = (
    "이름: 김서준\n"
    "한 줄: 백엔드\n"
    "연차: 5\n"
    "소개: 서버를 만듭니다\n"
    "경력:\n"
    "푸시 | 백엔드 | 2020-01 | 2024-03\n"
    "기술: Kotlin, Spring\n"
)

DRAFT = {
    "displayName": "김서준",
    "headline": "백엔드",
    "tenureYears": 5,
    "intro": "서버를 만듭니다",
    "careers": [{
        "company": "푸시",
        "title": "백엔드",
        "start": "2020-01",
        "end": "2024-03",
    }],
    "projects": [],
    "skills": ["Kotlin", "Spring"],
}

BLANK = {
    "displayName": "",
    "headline": "",
    "tenureYears": None,
    "intro": "",
    "careers": [],
    "projects": [],
    "skills": [],
}


def test_labeled_fixture_fills_the_draft():
    assert parse_profile_draft(FIXTURE) == DRAFT


def test_empty_text_returns_blank_fields():
    assert parse_profile_draft("") == BLANK


def test_tenure_year_suffix_is_an_integer():
    draft = parse_profile_draft("연차: 5년")
    assert draft["tenureYears"] == 5
    assert draft["displayName"] == ""
    assert draft["careers"] == []
    assert draft["skills"] == []


def test_missing_or_non_numeric_tenure_is_null():
    assert parse_profile_draft("이름: 김서준")["tenureYears"] is None
    assert parse_profile_draft("연차: 많음")["tenureYears"] is None


def test_career_on_the_label_line():
    draft = parse_profile_draft("경력: 푸시 | 백엔드 | 2020-01 | 2024-03")
    assert draft["careers"] == DRAFT["careers"]


def test_skills_drop_blank_items():
    assert parse_profile_draft("기술: Kotlin, , Spring,")["skills"] == [
        "Kotlin", "Spring"]


def _nodes(content):
    return [
        (node["type"], node["attrs"].get("level"),
         "".join(child.get("text", "") for child in node["content"]))
        for node in content["content"]
    ]


def test_draft_to_document_builds_headed_sections_and_round_trips():
    draft = {
        "displayName": "한서윤",
        "headline": "백엔드 개발자",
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
        "skills": ["Kotlin", "Spring"],
    }
    content, blocks = draft_to_document(draft, "원문")
    assert _nodes(content) == [
        ("heading", 2, "한 줄"),
        ("paragraph", None, "백엔드 개발자"),
        ("heading", 2, "소개"),
        ("paragraph", None, "결제 서버를 만들어요."),
        ("heading", 2, "경력"),
        ("paragraph", None, "모노랩 | 백엔드 | 2023-03-01 |  | 결제 시스템"),
        ("heading", 2, "프로젝트"),
        ("paragraph", None, "카트메이트 — 장보기 추천"),
        ("heading", 2, "기술"),
        ("paragraph", None, "Kotlin, Spring"),
    ]
    assert [block.id for block in blocks] == [
        f"block-{index}" for index in range(1, len(blocks) + 1)]
    assert all(block.claim_status == "UNSUPPORTED" for block in blocks)
    validate_document_content(content, blocks)


def test_blank_draft_falls_back_to_intro_heading_and_raw_paragraphs():
    content, blocks = draft_to_document(BLANK, "첫 줄\n\n둘째 줄")
    assert _nodes(content) == [
        ("heading", 2, "소개"),
        ("paragraph", None, "첫 줄"),
        ("paragraph", None, "둘째 줄"),
    ]
    validate_document_content(content, blocks)


def test_only_sections_with_content_are_emitted():
    content, blocks = draft_to_document({**BLANK, "skills": ["Go"]}, "")
    assert _nodes(content) == [
        ("heading", 2, "기술"),
        ("paragraph", None, "Go"),
    ]
    validate_document_content(content, blocks)


class _AsUser:
    def __init__(self, app, user):
        self.app = app
        self.user = user

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            scope.setdefault("state", {})["user"] = self.user
        await self.app(scope, receive, send)


class _Sources:
    def __init__(self, rows):
        self.rows = rows
        self.qualities = {}

    async def get(self, user_id, id_):
        row = self.rows.get((user_id, id_))
        if row is None:
            raise NotFoundError()
        return row[0]

    async def content(self, user_id, id_):
        row = self.rows.get((user_id, id_))
        if row is None:
            raise NotFoundError()
        return row[1]

    async def set_text_quality(self, user_id, id_, quality):
        self.qualities[(user_id, id_)] = quality


def _source(user_id, body: bytes, mime="text/plain", name="profile.txt") -> ent.Source:
    return ent.Source(
        id=SOURCE_ID, user_id=user_id, file_name=name,
        mime_type=mime, size=len(body), sha256="abc",
        path=f"db://sources/{SOURCE_ID}", status="STORED", created_at=NOW)


def _client(rows, config=None) -> TestClient:
    sources = _Sources(rows)
    evidence = EvidenceService.__new__(EvidenceService)
    evidence.sources = sources
    app = FastAPI()
    app.add_exception_handler(DomainError, domain_error_handler)
    app.include_router(router, prefix="/api/v1")
    app.add_middleware(_AsUser, user=ent.User(
        id=USER_ID, display_name="Ada", created_at=NOW))
    app.state.deps = SimpleNamespace(
        sources=sources, evidence=evidence, config=config)
    return TestClient(app)


def test_profile_draft_route_returns_the_parsed_source():
    body = FIXTURE.encode()
    res = _client({(USER_ID, SOURCE_ID): (_source(USER_ID, body), body)}).get(
        f"/api/v1/sources/{SOURCE_ID}/profile-draft")
    assert res.status_code == 200
    assert res.json() == {"data": DRAFT}


def test_profile_draft_route_uses_the_llm_parser_when_configured(monkeypatch):
    calls = {}

    async def fake(text, *, plan, config):
        calls["text"] = text
        calls["plan"] = plan
        calls["config"] = config
        return {**DRAFT, "displayName": "한서윤", "projects": [{
            "name": "카트메이트", "description": "장보기 추천",
            "start": "2025", "end": "2025",
        }]}

    monkeypatch.setattr(
        "app.api.routers.evidence.parse_profile_draft_llm", fake)
    body = FIXTURE.encode()
    config = object()
    res = _client(
        {(USER_ID, SOURCE_ID): (_source(USER_ID, body), body)}, config).get(
        f"/api/v1/sources/{SOURCE_ID}/profile-draft")
    assert res.status_code == 200
    assert res.json()["data"]["displayName"] == "한서윤"
    assert res.json()["data"]["projects"][0]["name"] == "카트메이트"
    assert calls["plan"] == "FREE"
    assert calls["config"] is config


def test_other_users_source_is_404():
    body = FIXTURE.encode()
    res = _client({(OTHER_ID, SOURCE_ID): (_source(OTHER_ID, body), body)}).get(
        f"/api/v1/sources/{SOURCE_ID}/profile-draft")
    assert res.status_code == 404
    assert res.json()["error"]["code"] == "NOT_FOUND"


def _pdf(body: bytes) -> TestClient:
    return _client({(USER_ID, SOURCE_ID): (
        _source(USER_ID, body, "application/pdf", "cv.pdf"), body)})


def _draft(client: TestClient):
    return client.get(f"/api/v1/sources/{SOURCE_ID}/profile-draft")


def test_a_seeded_pdf_source_without_its_file_is_422_not_500():
    res = _draft(_pdf(b""))
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "UNREADABLE_SOURCE"
    assert res.json()["error"]["details"] == {"field": "sourceId", "textQuality": "UNREADABLE"}


def test_a_pdf_pdfplumber_cannot_read_is_422_not_500():
    for body in (b"%PDF-1.4\n%%EOF\n", b"%PDF-1.4\n1 0 obj\n<<", b"not a pdf at all"):
        res = _draft(_pdf(body))
        assert res.status_code == 422, body
        assert res.json()["error"]["code"] == "UNREADABLE_SOURCE"
        assert res.json()["error"]["details"] == {"field": "sourceId", "textQuality": "UNREADABLE"}


def test_a_readable_pdf_without_text_is_unreadable_not_a_blank_draft():
    from app.infrastructure.doc_render import render_pdf

    res = _draft(_pdf(render_pdf([""])))
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "UNREADABLE_SOURCE"


def test_a_readable_pdf_with_text_is_parsed():
    from app.infrastructure.doc_render import render_pdf

    res = _draft(_pdf(render_pdf(["Name: Ada Lovelace, backend engineer"])))
    assert res.status_code == 200
    assert res.json()["data"]["intro"] == ""


def test_short_or_garbled_text_sources_are_unreadable():
    for body in ("짧은 이력서".encode(), ("가" * 30 + "\x00" * 10).encode()):
        res = _client({(USER_ID, SOURCE_ID): (_source(USER_ID, body), body)}).get(
            f"/api/v1/sources/{SOURCE_ID}/profile-draft")
        assert res.status_code == 422
        assert res.json()["error"]["code"] == "UNREADABLE_SOURCE"
        assert res.json()["error"]["details"] == {
            "field": "sourceId", "textQuality": "UNREADABLE"}


def test_a_text_source_without_its_file_is_422():
    res = _client({(USER_ID, SOURCE_ID): (_source(USER_ID, b""), b"")}).get(
        f"/api/v1/sources/{SOURCE_ID}/profile-draft")
    assert res.status_code == 422


def test_a_store_outage_is_still_500():
    class _Down(_Sources):
        async def content(self, user_id, id_):
            raise RuntimeError("db down")

    body = b"x"
    sources = _Down({(USER_ID, SOURCE_ID): (_source(USER_ID, body), body)})
    evidence = EvidenceService.__new__(EvidenceService)
    evidence.sources = sources
    app = FastAPI()
    app.add_exception_handler(DomainError, domain_error_handler)
    app.include_router(router, prefix="/api/v1")
    app.add_middleware(_AsUser, user=ent.User(
        id=USER_ID, display_name="Ada", created_at=NOW))
    app.state.deps = SimpleNamespace(sources=sources, evidence=evidence)
    res = TestClient(app, raise_server_exceptions=False).get(
        f"/api/v1/sources/{SOURCE_ID}/profile-draft")
    assert res.status_code == 500
    assert res.json()["error"]["code"] == "INTERNAL"
