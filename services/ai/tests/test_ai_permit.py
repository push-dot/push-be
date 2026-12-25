"""No request to an AI provider leaves without the user's agreement (app/framework/permit.py).

The model, the database and the provider's client are real; only the network is replaced, so what counts here is
whether a request was sent.
"""

from __future__ import annotations

import ast
import json
import os
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from langchain_core.messages import HumanMessage

from app.config import Config
from app.domain import entities as ent
from app.domain.employer_chat import bind_employer_plan, reset_employer_plan
from app.domain.errors import DomainError
from app.domain.profile_draft import parse_profile_draft
from app.domain.services.ai import AIGate
from app.framework.fit_judge import judge_fit
from app.framework.models import chat_model
from app.framework.permit import CONSENT_REQUIRED, AiPermit
from app.framework.profile_draft_llm import parse_profile_draft_llm
from app.harness import memory
from app.harness.model import GateModel
from app.infrastructure.openai_client import OpenAIClient
from app.ingest import vision_text

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
needs_pg = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")
pytestmark = pytest.mark.real_permit

FREE = "deepseek/deepseek-v4.1-flash-1017"
CONFIG = Config(managed_ai_key="k", ai_base_url="https://openrouter.ai/api/v1")
SRC = Path(__file__).resolve().parents[1] / "src"


@pytest.fixture
def sent(monkeypatch):
    """Bodies of the requests that reached the provider."""
    bodies: list = []

    async def answer(_self, request):
        body = json.loads(await request.aread())
        bodies.append(body)
        if body.get("stream"):
            chunk = {
                "id": "1",
                "object": "chat.completion.chunk",
                "created": 1,
                "model": FREE,
                "choices": [
                    {
                        "index": 0,
                        "delta": {"role": "assistant", "content": "ok"},
                        "finish_reason": "stop",
                    }
                ],
            }
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                content=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode(),
            )
        return httpx.Response(
            200,
            json={
                "id": "1",
                "object": "chat.completion",
                "created": 1,
                "model": FREE,
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "ok"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", answer)
    return bodies


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    try:
        yield DB(pool)
    finally:
        await pool.close()


@pytest.fixture
async def user(db):
    """A user who has not agreed."""
    user_id = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'permit')",
        user_id,
        str(user_id),
    )
    yield user_id
    await db.q().execute("DELETE FROM users WHERE id = $1", user_id)


async def agree(db, user_id, on: bool = True) -> None:
    await db.q().execute(
        "INSERT INTO user_consents (user_id, ai_transfer_at, ai_transfer_version) "
        "VALUES ($1, CASE WHEN $2::boolean THEN now() END, CASE WHEN $2::boolean THEN '1.0' END) "
        "ON CONFLICT (user_id) DO UPDATE SET ai_transfer_at = EXCLUDED.ai_transfer_at, "
        "ai_transfer_version = EXCLUDED.ai_transfer_version",
        user_id,
        on,
    )


async def refused(awaitable) -> None:
    with pytest.raises(DomainError) as err:
        await awaitable
    assert (err.value.status, err.value.code) == (403, CONSENT_REQUIRED)


def model(permit, **kwargs):
    return chat_model(permit=permit, api_key="k", model=FREE, base_url=CONFIG.ai_base_url, **kwargs)


async def read(stream) -> str:
    return "".join([str(getattr(chunk, "content", chunk)) async for chunk in stream])


@needs_pg
async def test_an_agreement_taken_back_stops_the_next_request(db, user, sent):
    chat = model(AiPermit(db.q, user))
    question = [HumanMessage(content="hi")]
    await refused(chat.ainvoke(question))
    await refused(read(chat.astream(question)))
    await refused(chat.bind_tools([]).ainvoke(question))
    assert sent == []

    await agree(db, user)
    assert (await chat.ainvoke(question)).content == "ok"
    assert await read(chat.astream(question)) == "ok"
    assert len(sent) == 2

    await agree(db, user, on=False)
    await refused(chat.ainvoke(question))
    assert len(sent) == 2


@needs_pg
async def test_a_company_turn_needs_the_agreement_but_not_the_switch_for_own_files(db, user, sent):
    await db.q().execute(
        "INSERT INTO user_settings (user_id, allow_ai_read_my_files) VALUES ($1, false)", user
    )
    permit = AiPermit(db.q, user)
    token = bind_employer_plan("")
    try:
        await refused(permit.check())
        await agree(db, user)
        await permit.check()
    finally:
        reset_employer_plan(token)
    await refused(permit.check())


async def test_no_user_or_no_database_means_no_request(sent):
    await refused(model(AiPermit(None, uuid4())).ainvoke("hi"))
    await refused(model(AiPermit(lambda: None, None)).ainvoke("hi"))
    with pytest.raises(RuntimeError):
        model(AiPermit(None, None)).invoke("hi")
    assert sent == []


@needs_pg
async def test_each_path_without_an_agreement_sends_nothing(db, user, sent, monkeypatch):
    text = "이름: 김서준\n기술: Kotlin"
    permit = AiPermit(db.q, user)
    gate = AIGate(db, "k", OpenAIClient(base_url=CONFIG.ai_base_url, config=CONFIG), config=CONFIG)
    ai = ent.AiOptions(provider="OPENAI", model=FREE, effort="LOW")
    turn = GateModel(gate, str(user), ai, None, {})

    assert await parse_profile_draft_llm(text, permit=permit, config=CONFIG) == parse_profile_draft(
        text
    )
    await refused(
        judge_fit(
            ["Python"], [], "", text, "FREE", permit=permit, config=CONFIG, gate=gate, user_id=user
        )
    )
    await refused(gate.complete(user, ai, "", "질문"))
    await refused(read(gate.stream(user, ai, "", "질문", {})))
    await refused(gate.complete(user, ai.model_copy(update={"web_search": True}), "", "질문"))
    assert await gate.company_research("회사", user_id=user) == ""
    await refused(turn.ainvoke([HumanMessage(content="질문")]))
    await refused(read(turn.astream([HumanMessage(content="질문")])))
    await refused(memory._invoke(turn, [HumanMessage(content="요약")]))

    async def pages(_data):
        return [b"png"]

    monkeypatch.setattr(vision_text, "render_pdf_pages", pages)
    await refused(vision_text.vision_read_pdf(b"%PDF", permit=permit, config=CONFIG, plan="FREE"))
    assert sent == []
    failed = await db.q().fetchval(
        "SELECT count(*) FROM ai_usage WHERE user_id = $1 AND status NOT IN ('RESERVED', 'RELEASED')",
        user,
    )
    assert failed == 0, "a missing agreement is not a failure of the provider"

    await agree(db, user)
    await gate.complete(user, ai, "", "질문")
    await turn.ainvoke([HumanMessage(content="질문")])
    assert len(sent) == 2, "the same calls go out once the user agreed"


def test_a_model_cannot_be_built_without_naming_the_user():
    with pytest.raises(TypeError):
        chat_model(api_key="k", model=FREE, base_url="u")  # type: ignore[call-arg]  # the missing user is the test
    with pytest.raises(TypeError):
        model(None)
    with pytest.raises(TypeError):
        model(SimpleNamespace(check=None))


def _calls(name: str) -> dict[str, int]:
    """File -> number of calls of something named so, over the whole service."""
    found: dict[str, int] = {}
    for path in SRC.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if (
                isinstance(node, ast.Call)
                and getattr(node.func, "attr", getattr(node.func, "id", "")) == name
            ):
                key = path.relative_to(SRC).as_posix()
                found[key] = found.get(key, 0) + 1
    return found


def test_nothing_reaches_a_provider_around_the_permit():
    """A new caller has to go through chat_model(). The raw client is used in one file only, and asks there itself."""
    markers = ("/chat/completions", "/embeddings", "ChatOpenAI", "ChatAnthropic", "init_chat_model")
    senders = {
        path.relative_to(SRC).as_posix()
        for path in SRC.rglob("*.py")
        if any(marker in path.read_text(encoding="utf-8") for marker in markers)
    }
    assert senders == {"app/framework/models.py", "app/infrastructure/openai_client.py"}
    assert _calls("chat") == {"app/domain/services/ai.py": 4}
    assert _calls("chat_stream") == {"app/domain/services/ai.py": 1}
    source = (SRC / "app/domain/services/ai.py").read_text(encoding="utf-8")
    assert source.count("await self._permit(user_id).check()") == 4
    assert _calls("probe_managed_completion") == {"app/queue/circuit.py": 1}, (
        "the health check sends only the word ping"
    )
