"""A call that fails and is answered with nothing is logged, with its error type only."""
from types import SimpleNamespace

import httpx

from app.harness.personal import event_classify, mail_classify
from app.ingest import web_github


async def _fail(*_args, **_kwargs):
    raise PermissionError("secret words")


def _said(caplog, line):
    assert line in caplog.text
    assert "secret words" not in caplog.text


async def test_a_failed_classifier_call_is_logged(monkeypatch, caplog):
    for module, call, line in (
        (mail_classify, mail_classify.classify_messages,
         "mail classification failed: PermissionError"),
        (event_classify, event_classify.classify_events,
         "event classification failed: PermissionError"),
    ):
        monkeypatch.setattr(module, "single_call", _fail)
        monkeypatch.setattr(module, "light_model", lambda _model: object())
        monkeypatch.setattr(module, "with_managed_default",
                            lambda _raw: {
            "provider": "OPENAI", "model": "m", "effort": "low", "api_key": "k"})
        deps = SimpleNamespace(ai=SimpleNamespace(gate=object()))
        assert await call(deps, "u", [{"id": "1"}]) is None
        _said(caplog, line)


async def test_an_unreachable_github_is_logged(caplog):
    def away(request):
        raise httpx.ConnectError("secret words")

    transport = httpx.MockTransport(away)
    assert await web_github.fetch_github_tree("o", "r", transport=transport) == []
    assert await web_github.fetch_github_file("o", "r", "a.py", transport=transport) == ""
    assert await web_github.fetch_github_context("o", transport=transport) == ""
    assert caplog.text.count("GitHub not reached: ConnectError") == 3
    assert "secret words" not in caplog.text
