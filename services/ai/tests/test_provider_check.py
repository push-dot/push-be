"""Offline tests for scripts/provider_check.py (no network, no real keys)."""

from __future__ import annotations

import asyncio
import json
import logging

import httpx
import pytest
from fastapi import FastAPI

from app.api.routers import internal as internal_router
from app.embedding.check import EMBED_TEXTS
from scripts import provider_check


@pytest.fixture(autouse=True)
def _staging_env(monkeypatch):
    monkeypatch.setenv("APP_ENV", "staging")
    monkeypatch.setenv("EMBEDDING_PROVIDER", "tei")
    monkeypatch.setenv("OPENROUTER_API_KEY", "test-openrouter-key")
    monkeypatch.setenv("RERANK_PROVIDER", "similarity")
    monkeypatch.setattr(provider_check, "RETRY_WAIT_S", 0.0)
    for name in ("DATABASE_URL", "BILLING_PG_URL", "PGHOST", "EVAL_ACCOUNT_EMAIL",
                 "PROVIDER_CHECK_AI_ORIGIN"):
        monkeypatch.delenv(name, raising=False)


def _embeddings(request: httpx.Request, *, count=None, dim=1024) -> httpx.Response:
    body = json.loads(request.content)
    size = len(body["inputs"]) if count is None else count
    return httpx.Response(200, json=[[0.1] * dim for _ in range(size)])


def _ok(request: httpx.Request) -> httpx.Response:
    if request.url.path.endswith("/embed"):
        return _embeddings(request)
    if request.url.path.endswith("/chat/completions"):
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "확인했습니다."}}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            },
        )
    return httpx.Response(404, json={})


def _rows(caplog) -> dict[str, dict]:
    return {
        row["scenario"]: row
        for row in (
            json.loads(record.message)
            for record in caplog.records
            if record.name == "provider_check"
        )
    }


async def test_all_scenarios_ok_exit_zero(caplog):
    with caplog.at_level(logging.INFO, logger="provider_check"):
        code = await provider_check.run(transport=httpx.MockTransport(_ok))
    assert code == 0
    rows = _rows(caplog)
    assert list(rows) == ["embedding", "rerank", "posting_analysis", "document"]
    assert all(row["status"] == "ok" and row["error"] is None for row in rows.values())
    assert all(isinstance(row["ms"], int) for row in rows.values())


async def test_http_500_fails_that_scenario_and_exits_one(caplog):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/embed"):
            body = json.loads(request.content)
            if len(body["inputs"]) == len(EMBED_TEXTS):
                return httpx.Response(500, json={"error": {"message": "boom"}})
        return _ok(request)

    with caplog.at_level(logging.INFO, logger="provider_check"):
        code = await provider_check.run(transport=httpx.MockTransport(handler))
    assert code == 1
    rows = _rows(caplog)
    assert rows["embedding"]["status"] == "fail"
    assert rows["embedding"]["error"] == "http_500"
    assert rows["rerank"]["status"] == "ok"
    assert rows["posting_analysis"]["status"] == "ok"
    assert rows["document"]["status"] == "ok"


async def test_wrong_vector_count_is_schema(caplog):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/embed"):
            body = json.loads(request.content)
            if len(body["inputs"]) == len(EMBED_TEXTS):
                return _embeddings(request, count=1)
        return _ok(request)

    with caplog.at_level(logging.INFO, logger="provider_check"):
        code = await provider_check.run(transport=httpx.MockTransport(handler))
    assert code == 1
    assert _rows(caplog)["embedding"]["error"] == "schema"


async def test_missing_completion_field_is_schema(caplog):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/chat/completions"):
            return httpx.Response(200, json={"choices": []})
        return _ok(request)

    with caplog.at_level(logging.INFO, logger="provider_check"):
        code = await provider_check.run(transport=httpx.MockTransport(handler))
    assert code == 1
    rows = _rows(caplog)
    assert rows["posting_analysis"]["error"] == "schema"
    assert rows["document"]["error"] == "schema"


async def test_slow_call_over_the_limit_is_slow(monkeypatch, caplog):
    monkeypatch.setattr(provider_check, "EMBED_LIMIT_S", 0.001)

    async def handler(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0.02)
        return _ok(request)

    with caplog.at_level(logging.INFO, logger="provider_check"):
        code = await provider_check.run(transport=httpx.MockTransport(handler))
    assert code == 1
    assert _rows(caplog)["embedding"]["error"] == "slow"


async def test_first_failure_then_retry_succeeds(caplog):
    calls = {"embedding": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/embed"):
            body = json.loads(request.content)
            if len(body["inputs"]) == len(EMBED_TEXTS):
                calls["embedding"] += 1
                if calls["embedding"] == 1:
                    return httpx.Response(500, json={})
        return _ok(request)

    with caplog.at_level(logging.INFO, logger="provider_check"):
        code = await provider_check.run(transport=httpx.MockTransport(handler))
    assert code == 0
    assert calls["embedding"] == 2
    assert _rows(caplog)["embedding"]["status"] == "ok"


async def test_failed_parts_are_tried_again_only_after_all_parts_and_a_pause(monkeypatch, caplog):
    monkeypatch.setattr(provider_check, "RETRY_WAIT_S", 60.0)
    seen = []

    async def pause(seconds):
        seen.append(f"pause {seconds:g}")

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/embed"):
            seen.append("embed")
            if len(json.loads(request.content)["inputs"]) == len(EMBED_TEXTS):
                return httpx.Response(500, json={})
        else:
            seen.append("completion")
        return _ok(request)

    monkeypatch.setattr(provider_check.asyncio, "sleep", pause)
    with caplog.at_level(logging.INFO, logger="provider_check"):
        code = await provider_check.run(transport=httpx.MockTransport(handler))
    assert code == 1
    assert seen.count("pause 60") == 1
    assert seen.index("pause 60") > max(i for i, what in enumerate(seen) if what == "completion")
    assert seen[seen.index("pause 60") + 1:] == ["embed"]
    tries = [(row["scenario"], row["try"], row["status"]) for row in
             (json.loads(r.message) for r in caplog.records if r.name == "provider_check")]
    assert tries == [("embedding", 1, "fail"), ("rerank", 1, "ok"), ("posting_analysis", 1, "ok"),
                     ("document", 1, "ok"), ("embedding", 2, "fail")]


async def test_logs_contain_no_key_or_prompt(monkeypatch, caplog):
    secret = "sk-or-v1-secret-value"
    monkeypatch.setenv("OPENROUTER_API_KEY", secret)
    with caplog.at_level(logging.INFO):
        code = await provider_check.run(transport=httpx.MockTransport(_ok))
    assert code == 0
    assert secret not in caplog.text
    assert provider_check.POSTING_USER not in caplog.text
    assert provider_check.DOCUMENT_USER not in caplog.text


async def test_production_app_env_refuses_to_start(monkeypatch):
    monkeypatch.setenv("APP_ENV", "production")
    with pytest.raises(SystemExit) as stop:
        await provider_check.run(transport=httpx.MockTransport(_ok))
    assert stop.value.code == 2


async def test_production_database_url_refuses_to_start(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "postgres://u:p@db.neon.tech/prod")
    with pytest.raises(SystemExit) as stop:
        await provider_check.run(transport=httpx.MockTransport(_ok))
    assert stop.value.code == 2


async def test_with_an_origin_the_server_runs_embedding_and_rerank(monkeypatch, caplog):
    monkeypatch.setenv("PROVIDER_CHECK_AI_ORIGIN", "https://ai.test")
    monkeypatch.setenv("AI_SHARED_SECRET", "shared")
    asked = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert not request.url.path.endswith("/embed")
        if request.url.path == "/internal/providers/check":
            assert request.headers["x-push-ai-secret"] == "shared"
            scenario = json.loads(request.content)["scenario"]
            asked.append(scenario)
            return httpx.Response(200 if scenario == "embedding" else 502, json={})
        return _ok(request)

    with caplog.at_level(logging.INFO, logger="provider_check"):
        code = await provider_check.run(transport=httpx.MockTransport(handler))
    assert code == 1
    assert asked == ["embedding", "rerank", "rerank"]
    assert _rows(caplog)["embedding"]["status"] == "ok"
    assert _rows(caplog)["rerank"]["error"] == "http_502"


@pytest.mark.parametrize(("scenario", "embed_status", "internal", "status"), [
    ("embedding", 200, "1", 200),
    ("rerank", 200, "1", 200),
    ("embedding", 500, "1", 502),
    ("chat", 200, "1", 400),
    ("embedding", 200, "", 404),
])
async def test_server_route(monkeypatch, scenario, embed_status, internal, status):
    app = FastAPI()
    app.include_router(internal_router.router)
    real = httpx.AsyncClient

    def handler(request: httpx.Request) -> httpx.Response:
        return _embeddings(request) if embed_status == 200 else httpx.Response(embed_status)

    monkeypatch.setattr(internal_router.httpx, "AsyncClient",
                        lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    async with real(transport=httpx.ASGITransport(app=app), base_url="http://ai") as client:
        resp = await client.post("/internal/providers/check", json={"scenario": scenario},
                                 headers={"x-push-internal": internal})
    assert resp.status_code == status
