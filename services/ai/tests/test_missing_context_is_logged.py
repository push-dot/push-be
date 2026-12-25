"""A turn that goes on without a part of what it knows is logged, with the error type only."""
from types import SimpleNamespace

from app.harness import prompt_messages
from app.harness.personal import open_questions, upcoming


class _Down:
    def q(self):
        return self

    async def fetch(self, *args):
        raise ConnectionError("secret words")

    fetchrow = fetch


async def test_context_left_out_of_a_turn_is_logged(caplog):
    async def read():
        raise ConnectionError("secret words")

    assert await prompt_messages._or_nothing(read()) == []
    await open_questions.open_questions(_Down(), "c")
    assert await upcoming._rows(_Down(), "SELECT 1") == []
    for line in ("prompt read failed", "open cards not read", "upcoming rows not read"):
        assert f"{line}: ConnectionError" in caplog.text
    assert "secret words" not in caplog.text


async def test_a_company_plan_that_cannot_be_read_is_logged(caplog):
    from app.harness.runtime import HarnessRuntime

    async def company_plan(_id):
        raise ConnectionError("secret words")

    conversations = SimpleNamespace(company_plan=company_plan)
    runtime = HarnessRuntime(SimpleNamespace(conversations=conversations))
    assert await runtime._company_plan({"company_id": "c"}) is None
    assert "company plan not read: ConnectionError" in caplog.text
