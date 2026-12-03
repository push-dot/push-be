import logging

import pytest

from app.domain.errors import DomainError
from app.domain.entities import AiOptions
from app.framework.provider_failure import provider_failure
from app.harness.model import GateModel

SECRET = "sk-or-v1-SUPERSECRETKEY123"
REQUEST_BODY = "my private prompt text"


class ProviderHttpError(Exception):
    """Shape of openai.APIStatusError: status_code, body, and a str() that echoes the request."""

    def __init__(self, status, message, code=None):
        super().__init__(f"Error code: {status} - {message} headers=Bearer {SECRET} body={REQUEST_BODY}")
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
    assert out.message == "AI provider request failed"
    assert out.details == {"cause": cause, "providerStatus": status,
                           "provider": "OPENAI", "model": "gpt-x"}


def test_log_is_structured_and_free_of_secrets(caplog):
    err = ProviderHttpError(402, f"Insufficient credits, key {SECRET} api_key=abc", code=402)
    with caplog.at_level(logging.WARNING):
        out = provider_failure(err, "OPENAI", "gpt-x")
    rec = next(r for r in caplog.records if r.getMessage() == "provider call failed")
    assert (rec.provider, rec.model, rec.providerStatus, rec.cause, rec.providerCode) == (
        "OPENAI", "gpt-x", 402, "credit", 402)
    assert "Insufficient credits" in rec.providerMessage
    everything = repr(rec.__dict__) + rec.getMessage() + repr(out.details) + out.message
    assert SECRET not in everything and "abc" not in rec.providerMessage
    assert REQUEST_BODY not in everything
    assert rec.exc_info is None  # no traceback: it would carry str(err) with request echo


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
