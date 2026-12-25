"""An answer of the model provider whose body is not JSON is still a provider fault with a status."""
from __future__ import annotations

import httpx
import pytest

from app.framework.provider_failure import RATE_LIMIT, UPSTREAM, ProviderHttpError, category_of
from app.infrastructure.openai_client import OpenAIClient

MODEL = "deepseek/deepseek-v4.1-flash-1017"


def _client(status: int, body: bytes) -> OpenAIClient:
    client = OpenAIClient(base_url="https://llm.example.test/v1")
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(status, content=body)))
    return client


async def _drain(client: OpenAIClient) -> None:
    async for _ in client.chat_stream("k", MODEL, "", "hi", {}):
        pass


@pytest.mark.parametrize(("status", "cause"), [(429, RATE_LIMIT), (502, UPSTREAM), (503, UPSTREAM)])
@pytest.mark.parametrize("stream", [False, True])
async def test_an_error_page_keeps_its_status(status, cause, stream):
    client = _client(status, b"<html>bad gateway</html>")
    with pytest.raises(ProviderHttpError) as raised:
        await (_drain(client) if stream else client.chat("k", MODEL, "", "hi"))
    assert raised.value.status_code == status
    assert category_of(raised.value) == cause


async def test_a_broken_200_answer_is_a_provider_fault():
    with pytest.raises(ProviderHttpError) as raised:
        await _client(200, b'{"choices": [').chat("k", MODEL, "", "hi")
    assert category_of(raised.value) == UPSTREAM
