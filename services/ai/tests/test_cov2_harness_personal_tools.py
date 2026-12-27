"""harness/personal/tools.py: service-backed tools, approval skip, resume state parsing."""
from __future__ import annotations

import json
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from langgraph.types import Command

import app.harness.personal.tools as tools
from app.domain import entities as ent
from app.domain.pagination import PageRequest
from app.harness import binding
from app.harness.core_client import CoreClient
from app.harness.personal import career_tools, document_tools, tool_args
from app.harness.tools import ToolContext
from tests.cov_fakes import entity

USER = "99999999-9999-4999-8999-999999999999"
CONV = "77777777-7777-4777-8777-777777777777"


def _tool(name):
    return next(t for t in tools.PERSONAL_TOOLS if t.name == name)


def _ctx(db=None, mode="AUTO", core=None):
    return ToolContext(
        user_id=USER, company_id=None, conversation_id=CONV, job_id="job-1",
        tool_call_id="call-1", db=db, core=core or CoreClient("http://core.test", "secret"),
        access_mode=mode)


async def _run(name, args, ctx=None, svc=None):
    tool = _tool(name)
    token = binding.bound_services.set(svc)
    try:
        return await tool.run(ctx or _ctx(), tool.args_model.model_validate(args))
    finally:
        binding.bound_services.reset(token)


@pytest.mark.parametrize(("name", "args", "empty"), [
    ("list_documents", {}, {"items": []}),
    ("get_document", {"document_id": str(uuid4())}, {}),
    ("list_applications", {}, {"items": []}),
    ("prepare_interview", {"interview_id": str(uuid4())}, {"error": "UNAVAILABLE"}),
    ("search_career_context", {"query": "k8s"}, {"text": ""}),
])
@pytest.mark.parametrize("svc", [None, SimpleNamespace()])
async def test_service_tools_degrade_without_bound_services(name, args, empty, svc):
    assert await _run(name, args, svc=svc) == empty


async def test_list_and_get_documents_are_scoped_to_the_caller():
    doc = entity(ent.Document, user_id=UUID(USER), title="이력서")
    calls = []

    class Docs:
        async def list(self, user_id, application_id, kind, page):
            calls.append(("list", user_id, application_id, kind, page))
            return SimpleNamespace(items=[doc])

        async def get(self, user_id, document_id):
            calls.append(("get", user_id, document_id))
            return doc

    svc = SimpleNamespace(document_svc=Docs())
    listed = await _run("list_documents", {}, svc=svc)
    got = await _run("get_document", {"document_id": str(doc.id)}, svc=svc)

    assert listed["items"][0]["id"] == str(doc.id)
    assert listed["items"][0]["title"] == "이력서"
    assert "userId" not in listed["items"][0]
    assert got["id"] == str(doc.id)
    assert calls[0] == ("list", UUID(USER), None, None, PageRequest())
    assert calls[1] == ("get", UUID(USER), doc.id)


async def test_list_applications_is_scoped_to_the_caller():
    app = entity(ent.Application, user_id=UUID(USER))
    seen = []

    class Apps:
        async def list(self, user_id, status, q, page):
            seen.append((user_id, status, q))
            return SimpleNamespace(items=[app])

    out = await _run("list_applications", {}, svc=SimpleNamespace(application_svc=Apps()))
    assert [item["id"] for item in out["items"]] == [str(app.id)]
    assert seen == [(UUID(USER), None, "")]


async def test_prepare_interview_passes_ids_and_revision():
    interview_id = uuid4()
    op = entity(ent.Operation, user_id=UUID(USER), status=ent.OP_RUNNING)
    seen = []

    class Interviews:
        async def prepare(self, user_id, iid, revision, ai, model=None):
            seen.append((user_id, iid, revision, ai, model))
            return op

    out = await _run("prepare_interview",
                     {"interview_id": str(interview_id), "expected_revision": 3},
                     svc=SimpleNamespace(interviews=Interviews()))
    assert out["id"] == str(op.id) and out["status"] == ent.OP_RUNNING
    assert seen == [(UUID(USER), interview_id, 3, None, None)]


async def test_search_career_runs_rag_for_the_caller(monkeypatch):
    import app.framework.rag as rag
    seen = []

    async def collect(svc, state, seen_ids):
        seen.append((state, seen_ids))
        return "[관련 근거]\n- A\nb" if state["text"] else None

    monkeypatch.setattr(rag, "search_career_context", collect)
    svc = SimpleNamespace(ai=object())
    assert await _run("search_career_context", {"query": "결제"}, svc=svc) == {
        "text": "[관련 근거]\n- A\nb"}
    assert await _run("search_career_context", {}, svc=svc) == {"text": ""}
    assert seen[0] == ({"text": "결제", "user_id": USER, "job_id": "job-1"}, set())


async def test_fit_score_without_a_user_row_is_free(monkeypatch):
    seen = []

    async def fake(requirements, keywords, description, content, plan, **kwargs):
        seen.append((plan, bool(content)))
        return {
            "fitScore": 4.0 if content else 1.0,
            "parts": {}, "topGap": "", "plan": plan,
        }

    monkeypatch.setattr(career_tools, "judge_fit", fake, raising=False)
    out = await _run("get_fit_score", {
        "requirements": ["Python"], "keywords": ["Kafka"],
        "description": "", "content": "Python Kafka 경험"})
    assert set(out) == {"fitScore", "parts", "topGap", "plan"}
    assert out["plan"] == "FREE"
    assert seen == [("FREE", True)]
    empty = await _run("get_fit_score", {"document_id": str(uuid4())})
    assert empty["fitScore"] <= out["fitScore"]
    assert seen[1] == ("FREE", False)


class _Approvals:
    def __init__(self, existing=True):
        self.existing = existing
        self.executed = []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        return {"id": args[0]} if self.existing else None

    async def execute(self, sql, *args):
        self.executed.append(sql)


async def test_edit_document_always_ask_skip_leaves_the_document(monkeypatch):
    asked = []
    monkeypatch.setattr(document_tools, "interrupt", lambda payload: asked.append(payload) or {"option_id": "skip"})
    core_calls = []

    async def apply_edit(*args):
        core_calls.append(args)
        return {}

    monkeypatch.setattr(document_tools, "apply_edit", apply_edit)
    db = _Approvals(existing=True)
    out = await _run("edit_document", {"document_id": str(uuid4()), "after": "새 문장"},
                     ctx=_ctx(db=db, mode="ALWAYS_ASK"))
    assert out == {"skipped": True}
    assert core_calls == []
    assert db.executed == []
    assert asked[0]["awaiting"] == "approval" and asked[0]["kind"] == "DOCUMENT_EDIT"


async def test_edit_document_always_ask_without_an_answer_is_skipped(monkeypatch):
    monkeypatch.setattr(document_tools, "interrupt", lambda payload: None)
    out = await _run("edit_document", {"document_id": "00000000-0000-0000-0000-0000000000d1", "after": "새 문장"},
                     ctx=_ctx(db=_Approvals(existing=True), mode="ALWAYS_ASK"))
    assert out == {"skipped": True}


class _ResumeDB:
    def __init__(self, row):
        self.row = row
        self.executed = []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        if isinstance(self.row, Exception):
            raise self.row
        return self.row

    async def execute(self, sql, *args):
        self.executed.append((sql, args))


@pytest.fixture
def emitted(monkeypatch):
    out = []
    monkeypatch.setattr("app.harness.tools.get_stream_writer", lambda: out.append)
    return out


async def test_start_document_offers_a_choice_when_resume_json_is_active(emitted):
    db = _ResumeDB({"resume_state": json.dumps({"status": "active", "phase": "craft"})})
    out = await _run("start_document", {}, ctx=_ctx(db=db))
    choice = out["choice"]
    assert choice["gate"] == "start_document"
    assert [o["id"] for o in choice["options"]] == ["continue", "cancel"]
    assert emitted == [choice]
    assert any("INSERT INTO approvals" in sql for sql, _args in db.executed)
    assert not any("resume_state" in sql for sql, _args in db.executed)


@pytest.mark.parametrize("row", [
    {"resume_state": "{not json"},
    {"resume_state": json.dumps(["active"])},
    {"resume_state": None},
])
async def test_start_document_starts_fresh_when_state_is_unreadable(row, emitted):
    db = _ResumeDB(row)
    out = await _run("start_document", {}, ctx=_ctx(db=db))
    assert isinstance(out, Command)
    assert out.goto == "resume_flow"
    assert out.update["resume"] == {"status": "active", "phase": "mode_select"}
    assert db.executed[0][1][0] == CONV
    assert emitted == []


async def test_start_document_does_not_restart_a_flow_this_turn_finished(emitted):
    state = {"status": "done", "phase": "present", "job_id": "job-1"}
    db = _ResumeDB({"resume_state": json.dumps(state)})
    out = await _run("start_document", {}, ctx=_ctx(db=db))
    assert out["done"] is True
    assert db.executed == []
    assert emitted == []


async def test_start_document_restarts_a_flow_an_earlier_turn_finished(emitted):
    state = {"status": "done", "phase": "present", "job_id": "job-0"}
    db = _ResumeDB({"resume_state": json.dumps(state)})
    out = await _run("start_document", {}, ctx=_ctx(db=db))
    assert isinstance(out, Command)
    assert out.update["resume"] == {"status": "active", "phase": "mode_select"}


async def test_start_document_db_error_propagates_and_writes_nothing(emitted):
    # A failed read must not overwrite an active resume flow with a fresh one.
    db = _ResumeDB(RuntimeError("db down"))
    with pytest.raises(RuntimeError):
        await _run("start_document", {}, ctx=_ctx(db=db))
    assert db.executed == []
    assert emitted == []


async def test_a_fresh_document_does_not_read_the_last_flows_notes(emitted):
    class _FilesDB(_ResumeDB):
        async def execute(self, sql, *args):
            if sql.lstrip().startswith("DELETE FROM workspace_files"):
                self.files = {f for f in self.files
                              if f != args[1] and not f.startswith("01_agent_")}
            await super().execute(sql, *args)

    db = _FilesDB({"resume_state": json.dumps({"status": "done", "job_id": "job-0"})})
    db.files = {"00_notes.json", "01_agent_company.json", "resume.md"}
    out = await _run("start_document", {}, ctx=_ctx(db=db))
    assert out.goto == "resume_flow"
    assert db.files == {"resume.md"}


class _Record:
    """asyncpg.Record shape: key access, but not a dict."""

    def __init__(self, data):
        self._data = data

    def __getitem__(self, key):
        return self._data[key]

    def get(self, key, default=None):
        return self._data.get(key, default)


async def test_start_document_reads_resume_state_from_an_asyncpg_record(emitted):
    db = _ResumeDB(_Record({"resume_state": {"status": "active", "phase": "craft"}}))
    out = await _run("start_document", {}, ctx=_ctx(db=db))
    assert "choice" in out
    assert any("INSERT INTO approvals" in sql for sql, _args in db.executed)
    assert not any("resume_state" in sql for sql, _args in db.executed)


async def test_start_document_choice_survives_without_a_stream_writer():
    db = _ResumeDB({"resume_state": {"status": "active"}})
    out = await _run("start_document", {}, ctx=_ctx(db=db))
    assert out["choice"]["gate"] == "start_document"


async def test_prepare_interview_works_with_the_production_chat_service():
    from app.domain.services.conversation import ConversationService
    from tests.stubs import FakeDB
    svc = ConversationService(FakeDB(), None)
    called = []

    async def prepare(user_id, interview_id, revision, idem, *, model=None):
        called.append(interview_id)
        return {"status": "QUEUED"}

    svc.interviews.prepare = prepare
    interview_id = uuid4()
    out = await _run("prepare_interview", {"interview_id": str(interview_id)}, svc=svc)
    assert out == {"status": "QUEUED"}
    assert called == [interview_id]


async def test_each_edit_in_a_job_gets_its_own_approval(monkeypatch):
    # Without the tool call id, a second edit in the job reused the first, already resolved approval.
    asked = []
    monkeypatch.setattr(document_tools, "interrupt", lambda payload: asked.append(payload) or {"option_id": "skip"})
    monkeypatch.setattr("app.harness.tools.get_stream_writer", lambda: lambda _event: None)
    for call_id in ("call-1", "call-2"):
        ctx = _ctx(db=_Approvals(existing=True), mode="ALWAYS_ASK")
        ctx.tool_call_id = call_id
        await _run("edit_document", {"document_id": str(uuid4()), "after": "새 문장"}, ctx=ctx)
    assert asked[0]["approval_id"] != asked[1]["approval_id"]


@pytest.mark.parametrize("model", [tool_args.FitArgs, tool_args.PrepareArgs])
def test_model_supplied_ids_must_be_uuids(model):
    from pydantic import ValidationError
    field = "interview_id" if model is tool_args.PrepareArgs else "document_id"
    with pytest.raises(ValidationError):
        model.model_validate({field: "../../x"})


async def test_fit_score_treats_empty_ids_as_none(monkeypatch):
    async def fake(requirements, keywords, description, content, plan, **kwargs):
        return {"fitScore": 1.0, "parts": {}, "topGap": "", "plan": plan}

    monkeypatch.setattr(career_tools, "judge_fit", fake, raising=False)
    args = tool_args.FitArgs.model_validate({"posting_id": "", "document_id": ""})
    assert args.document_id is None
    out = await _run(
        "get_fit_score",
        {"document_id": "", "requirements": ["python"], "content": "python"})
    assert isinstance(out, dict) and "error" not in out


def _page_ctx(*texts):
    version = SimpleNamespace(blocks=[SimpleNamespace(text=t) for t in texts])

    class Docs:
        async def get(self, user_id, doc_id):
            return SimpleNamespace(latest_version_id=uuid4())

        async def get_version(self, user_id, doc_id, version_id):
            return version

    return SimpleNamespace(document_svc=Docs())


def _signs(hunks):
    return [(h["sign"], h["text"]) for h in hunks]


async def test_edit_approval_carries_the_whole_document_with_the_changed_lines_marked():
    args = tool_args.EditDocumentArgs.model_validate(
        {"document_id": str(uuid4()), "before": "결제 API 개발", "after": "결제 승인 API 재설계\nKafka 파이프라인"})
    token = binding.bound_services.set(
        _page_ctx("# 김서준", "모아페이", "결제 API 개발", "장애 대응"))
    try:
        hunks = await document_tools._page_hunks(_ctx(), args, document_tools._diff(args)["hunks"])
    finally:
        binding.bound_services.reset(token)
    assert _signs(hunks) == [
        ("", "# 김서준"), ("", "모아페이"), ("-", "결제 API 개발"),
        ("+", "결제 승인 API 재설계"), ("+", "Kafka 파이프라인"), ("", "장애 대응")]
    card = document_tools._document_event("j", "c", "d", hunks)
    assert card["summary"].startswith("2줄을 고쳤어요")


async def test_edit_approval_marks_the_whole_line_when_only_a_part_of_it_changes():
    args = tool_args.EditDocumentArgs.model_validate(
        {"document_id": str(uuid4()), "before": "개발", "after": "재설계"})
    token = binding.bound_services.set(_page_ctx("모아페이", "결제 API 개발 담당"))
    try:
        hunks = await document_tools._page_hunks(_ctx(), args, document_tools._diff(args)["hunks"])
    finally:
        binding.bound_services.reset(token)
    assert _signs(hunks) == [("", "모아페이"), ("-", "결제 API 개발 담당"), ("+", "결제 API 재설계 담당")]


@pytest.mark.parametrize("before", ["", "문서에 없는 문장"])
async def test_edit_approval_keeps_the_changed_block_when_the_document_has_no_such_text(before):
    args = tool_args.EditDocumentArgs.model_validate({"document_id": str(uuid4()), "before": before, "after": "새 문장"})
    changed = document_tools._diff(args)["hunks"]
    token = binding.bound_services.set(_page_ctx("모아페이"))
    try:
        assert await document_tools._page_hunks(_ctx(), args, changed) == changed
    finally:
        binding.bound_services.reset(token)


async def test_edit_approval_keeps_the_changed_block_when_the_document_cannot_be_read():
    from app.domain.errors import not_found

    class Docs:
        async def get(self, user_id, doc_id):
            raise not_found()

    args = tool_args.EditDocumentArgs.model_validate({"document_id": str(uuid4()), "before": "a", "after": "b"})
    changed = document_tools._diff(args)["hunks"]
    token = binding.bound_services.set(SimpleNamespace(document_svc=Docs()))
    try:
        assert await document_tools._page_hunks(_ctx(), args, changed) == changed
    finally:
        binding.bound_services.reset(token)


async def test_resume_offer_links_the_whole_draft(emitted):
    saved = {"status": "active", "phase": "craft", "profile_document_id": "d9",
             "drafts": {"markdown": "# 김서준\n- 결제 API"}}
    await _run("start_document", {}, ctx=_ctx(db=_ResumeDB({"resume_state": json.dumps(saved)})))
    assert "> [초안 전체 보기](/docs/push/d9) ›" in emitted[0]["token"] + emitted[1]["token"]
    saved.pop("profile_document_id")
    emitted.clear()
    await _run("start_document", {}, ctx=_ctx(db=_ResumeDB({"resume_state": json.dumps(saved)})))
    assert not any("/docs/push/" in str(e) for e in emitted)


@pytest.mark.parametrize("change", [{}, {"before": "같은 줄", "after": "같은 줄"}])
async def test_edit_document_without_a_change_tells_the_model_and_opens_no_card(change):
    db = SimpleNamespace(q=lambda: pytest.fail("no approval row for an edit that changes nothing"))
    out = await _run("edit_document", {"document_id": str(uuid4()), **change}, _ctx(db, "ALWAYS_ASK"))
    assert out == {"error": "NOTHING_TO_CHANGE"}


class _NoDocs:
    def __init__(self, err=None):
        self.err = err

    async def get(self, user_id, doc_id):
        from app.domain.errors import not_found

        raise self.err or not_found()


class _SourceRows:
    """fetchrow records a sources lookup. execute is never part of a refusal."""

    def __init__(self, row):
        self.row = row
        self.calls: list[tuple] = []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        if "FROM sources" not in sql:
            pytest.fail(sql)
        self.calls.append(args)
        return self.row

    async def execute(self, sql, *args):
        pytest.fail(sql)


@pytest.mark.parametrize("mode", ["ALWAYS_ASK", "AUTO"])
@pytest.mark.parametrize(("case", "row"), [("file", {"?column?": 1}), ("missing", None), ("internal", None)])
async def test_an_uploaded_file_is_refused_before_a_card(monkeypatch, mode, case, row):
    from app.domain.errors import DomainError

    async def _no_apply(*_args, **_kwargs):
        pytest.fail("apply")

    monkeypatch.setattr(document_tools, "interrupt", lambda payload: pytest.fail("card"))
    monkeypatch.setattr(document_tools, "emit", lambda event: pytest.fail("emit"))
    monkeypatch.setattr(document_tools, "apply_edit", _no_apply)
    doc_id = uuid4()
    err = DomainError(500, "INTERNAL", "x") if case == "internal" else None
    db = _SourceRows(row)
    out = await _run(
        "edit_document",
        {"document_id": str(doc_id), "before": "이전", "after": "이후"},
        _ctx(db, mode),
        svc=SimpleNamespace(document_svc=_NoDocs(err)),
    )
    if case == "file":
        assert out["error"] == "UPLOADED_FILE_READ_ONLY"
        assert out["sourceId"] == str(doc_id)
        assert "새 서류" in out["note"]
        assert db.calls == [(doc_id, UUID(USER))]
    elif case == "missing":
        assert out == {"error": "NOT_FOUND"}
    else:
        assert out == {"error": "INTERNAL"}
        assert db.calls == []


async def test_an_edit_with_a_number_from_nowhere_is_sent_back_before_any_card(monkeypatch):
    monkeypatch.setattr(
        document_tools, "interrupt", lambda payload: pytest.fail("no card for an invented number"))
    db = SimpleNamespace(q=lambda: pytest.fail("no approval row for an invented number"))
    svc = _page_ctx("# 이력서", "배송 API 개발, 응답 시간 30% 단축")
    out = await _run("edit_document", {"document_id": str(uuid4()), "before": "배송 API 개발",
                                       "after": "배송 API 개발로 매출 25% 증가"},
                     ctx=_ctx(db, "ALWAYS_ASK"), svc=svc)
    assert out == {"error": "UNSUPPORTED_NUMBER", "detail": ["25%"]}


@pytest.mark.parametrize(("after", "user_text"), [
    ("배송 API 개발, 응답 시간 30% 단축 주도", ""),   # from the document
    ("배송 API 개발, 팀원 4명 리드", "팀원은 4명이었어요"),  # from what the user said
])
async def test_an_edit_reusing_a_known_number_goes_to_the_card(monkeypatch, after, user_text):
    asked = []
    monkeypatch.setattr(
        document_tools, "interrupt", lambda payload: asked.append(payload) or {"option_id": "skip"})
    monkeypatch.setattr("app.harness.tools.get_stream_writer", lambda: lambda _event: None)
    ctx = _ctx(_Approvals(existing=True), "ALWAYS_ASK")
    ctx.user_text = user_text
    out = await _run("edit_document", {"document_id": str(uuid4()), "before": "배송 API 개발",
                                       "after": after},
                     ctx=ctx, svc=_page_ctx("# 이력서", "배송 API 개발, 응답 시간 30% 단축"))
    assert out == {"skipped": True}
    assert asked[0]["kind"] == "DOCUMENT_EDIT"
