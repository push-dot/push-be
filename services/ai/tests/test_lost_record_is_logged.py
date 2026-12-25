"""A record or a cleanup that fails without breaking anything is logged, by error type only."""
from types import SimpleNamespace

import httpx

from app import ratelimit
from app.browser import gateway
from app.harness import write_gate
from app.harness.personal import tool_core
from app.workers.handlers import notify


async def _fail(*_args, **_kwargs):
    raise PermissionError("secret words")


def _said(caplog, *lines):
    for line in lines:
        assert line in caplog.text
    assert "secret words" not in caplog.text


async def test_a_lost_audit_record_is_logged(monkeypatch, caplog):
    monkeypatch.setattr("app.audit.record_audit_event", _fail)
    await write_gate._audit_refusal(object(), {"user_id": "u"}, "tool", {}, "REASON")
    await tool_core._audit_read(SimpleNamespace(db=object(), user_id="u"), "code", "step", None, {})
    page = SimpleNamespace(url="https://example.com/a")
    session = SimpleNamespace(page=page, domain="example.com")
    db = SimpleNamespace(q=lambda: SimpleNamespace(execute=_fail))
    ctx = SimpleNamespace(db=db, user_id="u")
    await gateway.record_action(ctx, action="click", session=session)
    await ratelimit.sweep(SimpleNamespace(execute=_fail))
    _said(caplog, "refusal audit not written: PermissionError",
          "read audit not written: PermissionError",
          "browser audit not written: PermissionError",
          "old rate limit rows not deleted: PermissionError")


async def test_unreadable_push_receipts_are_logged(caplog):
    class _Redis:
        async def zrangebyscore(self, *args, **kwargs):
            return [("ticket|9999999999|token", 1)]

        async def zrem(self, *args):
            return 0

    def away(request):
        raise httpx.ConnectError("secret words")

    async with httpx.AsyncClient(transport=httpx.MockTransport(away)) as client:
        assert await notify.check_receipts("t", client, _Redis(), _fail) == 0
    _said(caplog, "expo receipts not read: ConnectError")
