import logging

import pytest

from app.domain.errors import DomainError
from app.domain.entities import AiOptions
from app.framework.provider_failure import provider_failure, provider_request_id
from app.harness.model import GateModel

SECRET = "sk-or-v1-SUPERSECRETKEY123"
JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlMTIz"
REQUEST_BODY = "my private prompt text"


class ProviderHttpError(Exception):
    """Shape of openai.APIStatusError: status_code, body, and a str() that echoes the request."""

    def __init__(self, status, message, code=None):
        super().__init__(f"Error code: {status} - {message} headers=Authorization: Bearer {JWT} key={SECRET} body={REQUEST_BODY}")
        self.status_code = status
        self.body = {"error": {"message": message, "code": code}}


@pytest.mark.parametrize("status,cause", [
    (401, "auth"), (403, "auth"), (402, "credit"), (404, "not_found"),
    (429, "rate_limit"), (500, "upstream"), (None, "upstream"),
])
def test_category_by_status(status, cause):
    err = ProviderHttpError(status, "nope") if status else RuntimeError("socket closed")
    out = provider_failure(err, "OPENAI", "gpt-x")
    assert (out.status, out.code) == (502, "PROVIDER_ERROR")
    expected = ("AI provider credits are insufficient for this request"
                if cause == "credit" else "AI provider request failed")
    assert out.message == expected
    assert out.details == {"cause": cause, "providerStatus": status,
                           "provider": "OPENAI", "model": "gpt-x"}


def test_log_has_structured_fields_only(caplog):
    err = ProviderHttpError(
        402, f"Insufficient credits {REQUEST_BODY} Authorization: Bearer {JWT} key {SECRET}", code=402)
    with caplog.at_level(logging.WARNING):
        out = provider_failure(err, "OPENAI", "gpt-x")
    rec = next(r for r in caplog.records if r.getMessage() == "provider call failed")
    assert (rec.provider, rec.model, rec.providerStatus, rec.cause, rec.providerCode,
            rec.errorType) == ("OPENAI", "gpt-x", 402, "credit", 402, "ProviderHttpError")
    assert not hasattr(rec, "providerMessage")
    everything = repr(rec.__dict__) + rec.getMessage() + repr(out.details) + out.message
    for leaked in (SECRET, JWT, "Bearer", REQUEST_BODY, "Insufficient"):
        assert leaked not in everything
    assert rec.exc_info is None
    assert out.__cause__ is None


def test_provider_request_id_comes_from_sdk_or_response_headers():
    class WithId(Exception):
        request_id = "req_abc-123"

    class Response:
        def __init__(self):
            self.headers = {"x-request-id": "req_header"}

    with_response = Exception("boom")
    with_response.response = Response()
    assert provider_request_id(WithId()) == "req_abc-123"
    assert provider_request_id(with_response) == "req_header"
    bad = Exception("boom")
    bad.request_id = "not a safe request id"
    assert provider_request_id(bad) is None


def test_free_text_provider_code_is_dropped(caplog):
    err = ProviderHttpError(400, "bad", code=f"bad request {REQUEST_BODY}")
    with caplog.at_level(logging.WARNING):
        out = provider_failure(err, "OPENAI", "gpt-x")
    rec = next(r for r in caplog.records if r.getMessage() == "provider call failed")
    assert rec.providerCode is None and out.details["cause"] == "upstream"


def test_moderation_403_is_not_auth():
    err = ProviderHttpError(403, "flagged")
    err.body["error"]["metadata"] = {"reasons": ["violence"], "flagged_input": "x"}
    assert provider_failure(err, "OPENAI", "m").details["cause"] == "upstream"
    assert provider_failure(ProviderHttpError(403, "key limit"), "OPENAI", "m").details["cause"] == "auth"


def test_real_openai_sdk_exception_shapes():
    openai = pytest.importorskip("openai")
    import httpx

    def make(status, body):
        req = httpx.Request("POST", "https://openrouter.ai/api/v1/chat/completions",
                            headers={"Authorization": f"Bearer {SECRET}"})
        return openai.APIStatusError(
            "Error code: " + str(status), response=httpx.Response(status, request=req), body=body)

    out = provider_failure(make(402, {"error": {"message": "credits", "code": 402}}), "OPENAI", "m")
    assert out.details == {"cause": "credit", "providerStatus": 402, "provider": "OPENAI", "model": "m"}
    assert out.message == "AI provider credits are insufficient for this request"
    afford = provider_failure(
        ValueError("max_tokens 65536 requested, can only afford 64597"), "OPENAI", "m")
    assert afford.details["cause"] == "credit"
    assert provider_failure(openai.AuthenticationError(
        "x", response=httpx.Response(401, request=httpx.Request("POST", "https://x")), body=None),
        "OPENAI", "m").details["cause"] == "auth"
    assert provider_failure(make(404, None), "OPENAI", "m").details["cause"] == "not_found"
    assert provider_failure(make(429, {}), "OPENAI", "m").details["cause"] == "rate_limit"
    timeout = provider_failure(openai.APITimeoutError(
        request=httpx.Request("POST", "https://x")), "OPENAI", "m")
    assert timeout.details["cause"] == "upstream" and timeout.details["providerStatus"] is None


class _Runnable:
    def __init__(self, err):
        self.err = err

    async def ainvoke(self, messages, **kw):
        raise self.err


async def test_gate_model_call_surfaces_cause():
    model = GateModel(None, None, AiOptions(provider="OPENAI", model="m", effort="LOW"), None, {})
    with pytest.raises(DomainError) as e:
        await model._call(_Runnable(ProviderHttpError(401, "bad key")), [], {})
    assert e.value.details["cause"] == "auth" and e.value.details["providerStatus"] == 401
