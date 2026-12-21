"""Daily provider check: embedding, rerank, posting analysis and document completion.

    cd services/ai
    APP_ENV=staging OPENROUTER_API_KEY=... EMBEDDING_API_KEY=... \\
        uv run --no-sync python scripts/provider_check.py

One JSON line per scenario, exit 1 when any scenario fails. Alerting lives in
.github/workflows/provider-check.yml; no CI or deploy job depends on this script.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import sys
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "src"), str(ROOT)]

from app.config import load_config  # noqa: E402
from app.domain.plan_levers import levers_for  # noqa: E402
from app.embedding.factory import get_embedder, get_reranker  # noqa: E402
from app.infrastructure.openai_client import completion_body  # noqa: E402
from eval.safety import require_safe_eval_environment  # noqa: E402

log = logging.getLogger("provider_check")

EMBED_LIMIT_S = 10.0
RERANK_LIMIT_S = 10.0
COMPLETION_LIMIT_S = 30.0
MAX_TOKENS = 64

EMBED_TEXTS = (
    "결제 시스템 장애 대응 시간을 40% 줄였습니다.",
    "PostgreSQL 쿼리 튜닝으로 응답 속도를 개선했습니다.",
)
RERANK_QUERY = "백엔드 개발자 채용 공고"
RERANK_TEXTS = (
    "Python과 PostgreSQL을 사용하는 백엔드 개발자를 찾습니다.",
    "마케팅 콘텐츠 제작 경험이 필요합니다.",
    "결제 시스템 운영 경험이 있습니다.",
)
POSTING_SYSTEM = "너는 채용 공고를 분석하는 도우미야. 한 문장으로 답해."
POSTING_USER = (
    "다음 공고의 핵심 요구 역량 하나만 말해줘.\n\n"
    "백엔드 개발자 모집: Python, PostgreSQL, 3년 이상 경력."
)
DOCUMENT_SYSTEM = "너는 자기소개서를 다듬는 도우미야. 한 문장으로 답해."
DOCUMENT_USER = (
    "다음 문장을 자연스럽게 다듬어줘.\n\n"
    "결제 시스템을 운영하며 장애 대응 시간을 줄였습니다."
)


class SchemaError(ValueError):
    """The provider answered 200 with a body this check cannot use."""


def guard() -> None:
    """Refuse production before any request; staging is allowed for this probe."""
    env = dict(os.environ)
    app_env = (env.get("APP_ENV") or "").strip().lower()
    if app_env in {"prod", "production"}:
        print(f"provider check: APP_ENV={app_env} is production", file=sys.stderr)
        raise SystemExit(2)
    # safety.py's APP_ENV allowlist is for evals (test/dev only). Keep its
    # database-host guard, which is the production-data check that matters here.
    env["APP_ENV"] = "ci"
    require_safe_eval_environment(env)


def _ms(started: float) -> int:
    return int((time.perf_counter() - started) * 1000)


async def _embedding(client: httpx.AsyncClient) -> None:
    embedder = get_embedder(client)
    try:
        vectors = await embedder.embed(list(EMBED_TEXTS))
    except (KeyError, IndexError, TypeError):
        raise SchemaError("embedding payload") from None
    if len(vectors) != len(EMBED_TEXTS):
        raise SchemaError("embedding count")
    dim = getattr(embedder, "dim", None)
    for vector in vectors:
        if (
            not isinstance(vector, list)
            or len(vector) != dim
            or not all(isinstance(value, (int, float)) for value in vector)
        ):
            raise SchemaError("embedding vector")


async def _rerank(client: httpx.AsyncClient) -> None:
    reranker = get_reranker(client)
    try:
        scores = await reranker.rerank(RERANK_QUERY, list(RERANK_TEXTS))
    except (KeyError, IndexError, TypeError):
        raise SchemaError("rerank payload") from None
    if len(scores) != len(RERANK_TEXTS) or not all(
        isinstance(score, (int, float)) and math.isfinite(score) for score in scores
    ):
        raise SchemaError("rerank scores")


async def _completion(
    client: httpx.AsyncClient, cfg, model: str, system: str, user: str
) -> None:
    messages = [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ]
    body = completion_body(model, messages)
    body["max_tokens"] = MAX_TOKENS
    resp = await client.post(
        str(cfg.ai_base_url).rstrip("/") + "/chat/completions",
        json=body,
        headers={"Authorization": "Bearer " + str(cfg.managed_ai_key)},
    )
    resp.raise_for_status()
    try:
        payload = resp.json()
    except ValueError:
        raise SchemaError("completion json") from None
    try:
        text = payload["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        raise SchemaError("completion payload") from None
    if not isinstance(text, str) or not text.strip():
        raise SchemaError("completion text")


async def _attempt(limit_s: float, call) -> tuple[str | None, int]:
    started = time.perf_counter()
    try:
        await asyncio.wait_for(call(), timeout=limit_s)
    except TimeoutError:
        return "slow", _ms(started)
    except httpx.HTTPStatusError as err:
        return f"http_{err.response.status_code}", _ms(started)
    except SchemaError:
        return "schema", _ms(started)
    except Exception as err:
        return type(err).__name__, _ms(started)
    elapsed = _ms(started)
    if elapsed > limit_s * 1000:
        return "slow", elapsed
    return None, elapsed


async def _scenario(name: str, limit_s: float, call) -> dict:
    error, ms = await _attempt(limit_s, call)
    if error is not None:
        error, ms = await _attempt(limit_s, call)
    row = {
        "scenario": name,
        "status": "fail" if error is not None else "ok",
        "ms": ms,
        "error": error,
    }
    log.info(json.dumps(row, ensure_ascii=False))
    return row


async def run(transport: httpx.AsyncBaseTransport | None = None) -> int:
    guard()
    cfg = load_config()
    posting_model = levers_for("PERSONAL", "FREE", cfg).model
    document_model = levers_for("PERSONAL", "PRO", cfg).model
    async with httpx.AsyncClient(
        transport=transport, timeout=httpx.Timeout(COMPLETION_LIMIT_S + 5)
    ) as client:
        scenarios = (
            ("embedding", EMBED_LIMIT_S, lambda: _embedding(client)),
            ("rerank", RERANK_LIMIT_S, lambda: _rerank(client)),
            (
                "posting_analysis",
                COMPLETION_LIMIT_S,
                lambda: _completion(client, cfg, posting_model, POSTING_SYSTEM, POSTING_USER),
            ),
            (
                "document",
                COMPLETION_LIMIT_S,
                lambda: _completion(client, cfg, document_model, DOCUMENT_SYSTEM, DOCUMENT_USER),
            ),
        )
        rows = [await _scenario(name, limit_s, call) for name, limit_s, call in scenarios]
    return 1 if any(row["status"] == "fail" for row in rows) else 0


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    raise SystemExit(asyncio.run(run()))


if __name__ == "__main__":
    main()
