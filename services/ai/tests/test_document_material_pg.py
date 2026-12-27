"""A document the Bot starts itself works from the same material as the quick start: the posting
a link names, read from the database, and the person's one uploaded résumé. Real Postgres
(BILLING_PG_URL), the queued turn and a scripted provider that calls start_document."""

from __future__ import annotations

import asyncio
import json
import os
from dataclasses import replace
from uuid import uuid4

import pytest

from app.harness.personal.resume import material
from app.harness.personal.tools import enabled_personal_tools
from app.harness.registry import REGISTRY
from tests.provider_turn import Provider, _init_conn, answer, shorten, tool_call
from tests.provider_turn import chat as _chat

_RESUME = "김테스트 백엔드 3년. 결제 API를 Kotlin으로 만들었어요."
_ASK = "올린 이력서로 이 공고에 맞춘 이력서를 만들어 줘: "
_NAMED = "올린 이력서로 이력서 만들어 줘"


@pytest.fixture
async def pool():
    url = os.environ.get("BILLING_PG_URL")
    if not url:
        pytest.skip("BILLING_PG_URL not set")
    asyncpg = pytest.importorskip("asyncpg")
    made = await asyncpg.create_pool(url, min_size=1, max_size=4)
    app = await asyncpg.create_pool(url, min_size=0, max_size=4, init=_init_conn)
    _APP.append(app)
    yield made
    _APP.pop()
    await app.close()
    await made.close()


_APP: list = []


async def chat(pool, url):
    return await _chat(pool, url, app_pool=_APP[-1])


@pytest.fixture
def fetched(monkeypatch):
    shorten(monkeypatch)
    monkeypatch.setenv("APPLY_ON_WEB_ONLY", "true")
    monkeypatch.setitem(
        REGISTRY, "personal", replace(REGISTRY["personal"], tools=enabled_personal_tools()))
    urls: list[str] = []

    async def fake(url):
        urls.append(url)
        return "웹에서 읽은 공고"

    monkeypatch.setattr(material, "fetch_page_text", fake)

    async def fit(*_args, **_kwargs):
        return {"fitScore": 5.0, "parts": {}, "topGap": "도메인", "plan": "FREE"}

    monkeypatch.setattr("app.framework.fit_judge.judge_fit", fit)
    return urls


async def _posting(pool) -> str:
    company, posting = uuid4(), uuid4()
    await pool.execute("INSERT INTO companies (id, name) VALUES ($1, '모아페이')", company)
    await pool.execute(
        "INSERT INTO job_postings (id, company_id, company, title, job_category, career_min, "
        "career_max, location, employment_type, description, requirements, work_conditions, "
        "skills, preferred, search_text) VALUES ($1, $2, '모아페이', '결제 백엔드', 'dev', 0, 5, "
        "'서울', 'full_time', '정산 시스템을 만들어요', '[\"Kotlin\"]', '[]', '[]', '[]', 'x')",
        posting, company)
    return str(posting)


async def _resume(pool, user, name="이력서.pdf", text=_RESUME, kind="RESUME") -> str:
    source = uuid4()
    await pool.execute(
        "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, doc_kind, "
        "ocr_text, text_quality) VALUES ($1, $2, $3, 'application/pdf', 1, $4, 'p', $5, $6, "
        "'READABLE')", source, user, name, str(source), kind, text)
    return str(source)


async def _turn(pool, person, text: str, resume=None, **context) -> list[tuple[str, dict]]:
    job = await person.send(text)
    await pool.execute(
        "UPDATE ai_jobs SET payload = payload || $2::jsonb WHERE id = $1",
        job, json.dumps({"context": context, **({"resume": resume} if resume else {})}))
    # Core also writes the person's row; a link typed there is one the person gave.
    if text:
        await pool.execute(
            "INSERT INTO messages (id, user_id, conversation_id, role, text) "
            "VALUES ($1, $2, $3, 'USER', $4)", uuid4(), person.user, person.conversation, text)
    assert await asyncio.wait_for(person.work(), 30) == "done"
    rows = await pool.fetch(
        "SELECT type, payload FROM chat_events WHERE job_id = $1 ORDER BY id", job)
    return [(row["type"], json.loads(row["payload"])) for row in rows]


async def _inputs(pool, person) -> dict:
    raw = await pool.fetchval(
        "SELECT resume_state FROM conversations WHERE id = $1", person.conversation)
    state = json.loads(raw) if raw else {}
    # The app's pool encodes the text the flow writes once more.
    if isinstance(state, str):
        state = json.loads(state)
    return state.get("inputs") or {}


async def _to_the_end(pool, person, events) -> list[tuple[str, dict]]:
    """Taps the recommended option of every card until the flow asks nothing more."""
    said = list(events)
    for _ in range(12):
        cards = [body for kind, body in events if kind == "choice"]
        if not cards:
            return said
        card = cards[-1]
        option = card.get("recommended") or card["options"][0]["id"]
        tap = {"approvalId": card["id"], "optionId": option}
        events = await _turn(pool, person, "", resume=tap)
        said += events
    raise AssertionError("the flow did not end")


def _script(*before):
    return (*before, tool_call("start_document", "{}"),
            answer(json.dumps({"message": "확인했어요."})))


@pytest.mark.parametrize("ask", [_ASK, "Make a resume for this posting from my upload: "])
async def test_a_link_and_an_uploaded_resume_reach_the_flow(pool, fetched, ask):
    posting = await _posting(pool)
    link = material.posting_link(posting)
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        source = await _resume(pool, person.user)
        events = await _turn(pool, person, ask + link)
        inputs = await _inputs(pool, person)
        events = await _to_the_end(pool, person, events)
        asked = json.dumps(provider.asked[1:], ensure_ascii=False)
        provider.then(tool_call("apply_link", json.dumps({"posting_id": posting})), answer(link))
        later = len(provider.asked)
        await _turn(pool, person, "바로 지원해 줘")
    assert (inputs.get("postingId"), inputs["posting"]["description"]) == (
        posting, "정산 시스템을 만들어요")
    assert (inputs["attachments"], inputs["source"], inputs["fileName"]) == (
        [source], "external", "이력서.pdf")
    assert fetched == []
    assert "정산 시스템을 만들어요" in asked and "결제 API를 Kotlin" in asked
    said = json.dumps(events, ensure_ascii=False)
    assert "이력서.pdf" in said and "모아페이 공고에서 지원하기" in said, said[-1500:]
    assert f"posting_id {posting}" in json.dumps(provider.asked[later:], ensure_ascii=False)


async def test_a_named_resume_without_a_link_is_taken(pool, fetched):
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        source = await _resume(pool, person.user)
        await _resume(pool, person.user, "포트폴리오.pdf", kind="PORTFOLIO")
        await _turn(pool, person, _NAMED)
    assert (await _inputs(pool, person))["attachments"] == [source]


_BY_NAME = "1-text-numbers 내용으로 이력서 서류를 새로 만들어줘"


async def test_a_typed_library_file_is_the_attachment(pool, fetched):
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        first = await _resume(pool, person.user, "1-text-numbers.pdf", kind="OTHER")
        await _resume(pool, person.user, "3-picture-only.pdf", "다른 글", kind="OTHER")
        await _turn(pool, person, _BY_NAME)
    assert (await _inputs(pool, person))["attachments"] == [first]


async def test_unnamed_files_ask_which_one_before_a_card(pool, fetched):
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        await _resume(pool, person.user, "1-text-numbers.pdf", kind="OTHER")
        await _resume(pool, person.user, "3-picture-only.pdf", "다른 글", kind="OTHER")
        await _turn(pool, person, "이력서 만들어 줘")
    assert "CHOOSE_FILE" in json.dumps(provider.asked, ensure_ascii=False)
    assert await _inputs(pool, person) == {}
    assert await pool.fetchval("SELECT count(*) FROM approvals WHERE user_id = $1", person.user) == 0


async def test_a_named_file_of_another_person_is_not_taken(pool, fetched):
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        other = await chat(pool, provider.url)
        foreign = await _resume(pool, other.user, "1-text-numbers.pdf", kind="OTHER")
        await _turn(pool, person, _BY_NAME)
    assert not (await _inputs(pool, person)).get("attachments")
    assert foreign not in json.dumps(provider.asked, ensure_ascii=False)


@pytest.mark.parametrize("case", ["two", "same twice", "not readable", "someone else's", "pasted"])
async def test_which_uploaded_resume_is_taken(pool, fetched, case):
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        owner = person.user
        if case == "someone else's":
            owner = (await chat(pool, provider.url)).user
        source = await _resume(pool, owner)
        if case == "two":
            await _resume(pool, owner, "새 이력서.pdf", "다른 글")
        if case == "same twice":
            await pool.execute("UPDATE sources SET sha256 = 'x' WHERE id = $1", source)
            other = await _resume(pool, owner)
            await pool.execute("UPDATE sources SET sha256 = 'x' WHERE id = $1", other)
        if case == "not readable":
            await pool.execute(
                "UPDATE sources SET ocr_text = '', text_quality = 'UNREADABLE' WHERE id = $1",
                source)
        if case == "pasted":
            provider.then(
                tool_call("start_document", '{"experience_in_message": true}'),
                answer(json.dumps({"message": "확인했어요."})))
        await _turn(pool, person, _NAMED)
    taken = (await _inputs(pool, person)).get("attachments") or []
    assert len(taken) == (1 if case == "same twice" else 0), taken


@pytest.mark.parametrize("ask", [_ASK, "이력서 만들어줘 "])
async def test_attached_posting_and_file_keep_their_result(pool, fetched, ask):
    posting = await _posting(pool)
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        source = await _resume(pool, person.user)
        other = await _resume(pool, person.user, "새 이력서.pdf", "다른 글")
        await _turn(pool, person, ask, postingId=posting, evidenceIds=[source])
    inputs = await _inputs(pool, person)
    assert (inputs["postingId"], inputs["attachments"]) == (posting, [source]), other


@pytest.mark.parametrize("way", ["quick start", "start_document"])
async def test_a_push_link_is_read_from_the_database(pool, fetched, way):
    posting, second = await _posting(pool), await _posting(pool)
    text = f"이력서 만들어줘 {material.posting_link(posting)} {material.posting_link(second)}"
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        source = await _resume(pool, person.user)
        context = {"evidenceIds": [source]} if way == "quick start" else {}
        await _turn(pool, person, text, **context)
    inputs = await _inputs(pool, person)
    assert fetched == []
    assert inputs["postingId"] == posting
    assert "정산 시스템" in inputs["pages"][material.posting_link(second)]


@pytest.mark.parametrize("case", ["unknown", "draft"])
async def test_a_link_that_names_no_visible_posting_stays_a_link(pool, fetched, case):
    posting = await _posting(pool) if case == "draft" else str(uuid4())
    if case == "draft":
        await pool.execute("UPDATE job_postings SET status = 'DRAFT' WHERE id = $1::uuid", posting)
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        await _turn(pool, person, _ASK + material.posting_link(posting))
    inputs = await _inputs(pool, person)
    assert fetched == [material.posting_link(posting)]
    assert "postingId" not in inputs


async def test_a_page_the_turn_has_read_is_not_read_again(pool, fetched, monkeypatch):
    from types import SimpleNamespace

    reads: list[str] = []

    async def read(url, **_):
        reads.append(url)
        return SimpleNamespace(url=url, text="읽은 공고 본문")

    monkeypatch.setattr("app.harness.personal.reading_tools.fetch_page", read)
    link = "https://jobs.example.com/1"
    async with Provider(*_script(tool_call("read_page", json.dumps({"url": link})))) as provider:
        person = await chat(pool, provider.url)
        await _turn(pool, person, _ASK + link)
    assert (reads, fetched) == ([link], [])
    assert (await _inputs(pool, person))["pages"] == {link: "읽은 공고 본문"}


async def test_a_person_with_nothing_is_told_as_before(pool, fetched):
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        await _turn(pool, person, _NAMED)
    assert "NOTHING_TO_START_FROM" in json.dumps(provider.asked, ensure_ascii=False)


@pytest.mark.parametrize("given", ["attached posting", "the bot's posting"])
async def test_start_document_takes_the_posting_the_turn_has(pool, fetched, given):
    posting = await _posting(pool)
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        await _resume(pool, person.user)
        if given == "the bot's posting":
            bot = uuid4()
            await pool.execute(
                "INSERT INTO bots (id, user_id, kind, company_name, display_name, posting_id) "
                "VALUES ($1, $2, 'company', '모아페이', '모아페이', $3::uuid)",
                bot, person.user, posting)
            await pool.execute(
                "UPDATE conversations SET bot_id = $2 WHERE id = $1", person.conversation, bot)
        context = {"postingId": posting} if given == "attached posting" else {}
        await _turn(pool, person, _NAMED, **context)
    inputs = await _inputs(pool, person)
    assert (inputs.get("postingId"), inputs["posting"]["title"]) == (posting, "결제 백엔드")


async def test_a_file_attached_to_another_wording_is_the_one_taken(pool, fetched):
    async with Provider(*_script()) as provider:
        person = await chat(pool, provider.url)
        await _resume(pool, person.user)
        other = await _resume(pool, person.user, "새 이력서.pdf", "다른 글")
        await _turn(pool, person, "지원 서류 준비해 줘", evidenceIds=[other])
    assert (await _inputs(pool, person))["attachments"] == [other]
