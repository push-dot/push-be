"""Offline tests for scripts/provider_check.py (no network, no real keys)."""

from __future__ import annotations

import asyncio
import json
import logging

import httpx
import pytest

from scripts import provider_check


@pytest.fixture(autouse=True)
def _staging_env(monkeypatch):
    monkeypatch.setenv("APP_ENV", "staging")
    monkeypatch.setenv("EMBEDDING_PROVIDER", "api")
    monkeypatch.setenv("EMBEDDING_API_KEY", "test-embedding-key")
    monkeypatch.setenv("OPENROUTER_API_KEY", "test-openrouter-key")
    monkeypatch.setenv("RERANK_PROVIDER", "similarity")
    for name in ("DATABASE_URL", "BILLING_PG_URL", "PGHOST", "EVAL_ACCOUNT_EMAIL"):
        monkeypatch.delenv(name, raising=False)


def _embeddings(request: httpx.Request, *, count=None, dim=1024) -> httpx.Response:
    body = json.loads(request.content)
    inputs = body["input"]
    if isinstance(inputs, str):
        inputs = [inputs]
    size = len(inputs) if count is None else count
    return httpx.Response(
        200,
        json={"data": [{"index": i, "embedding": [0.1] * dim} for i in range(size)]},
    )


def _ok(request: httpx.Request) -> httpx.Response:
    if request.url.path.endswith("/embeddings"):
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
        if request.url.path.endswith("/embeddings"):
            body = json.loads(request.content)
            if len(body["input"]) == len(provider_check.EMBED_TEXTS):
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
        if request.url.path.endswith("/embeddings"):
            body = json.loads(request.content)
            if len(body["input"]) == len(provider_check.EMBED_TEXTS):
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
        if request.url.path.endswith("/embeddings"):
            body = json.loads(request.content)
            if len(body["input"]) == len(provider_check.EMBED_TEXTS):
                calls["embedding"] += 1
                if calls["embedding"] == 1:
                    return httpx.Response(500, json={})
        return _ok(request)

    with caplog.at_level(logging.INFO, logger="provider_check"):
        code = await provider_check.run(transport=httpx.MockTransport(handler))
    assert code == 0
    assert calls["embedding"] == 2
    assert _rows(caplog)["embedding"]["status"] == "ok"


async def test_logs_contain_no_key_or_prompt(monkeypatch, caplog):
    secret = "sk-or-v1-secret-value"
    monkeypatch.setenv("OPENROUTER_API_KEY", secret)
    monkeypatch.setenv("EMBEDDING_API_KEY", secret)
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
