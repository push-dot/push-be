from uuid import uuid4

import pytest

from app.harness.personal import memories
from app.harness.policy import Decision, Exposure, Tier, decide
from app.domain.access_mode import AccessMode

USER = uuid4()


class Rows:
    """user_memories for one user, in the order the SQL keeps them."""

    def __init__(self):
        self.texts: list[str] = []

    def q(self):
        return self

    async def fetch(self, sql, user_id, limit):
        assert "ORDER BY updated_at DESC" in sql and "archived_at IS NULL" in sql
        return [{"text": text} for text in self.texts[:limit]]

    async def fetchval(self, sql, _id, user_id, text):
        assert "ON CONFLICT (user_id, text)" in sql
        added = text not in self.texts
        if not added:
            self.texts.remove(text)
        self.texts.insert(0, text)
        return added

    async def execute(self, sql, *args):
        assert sql.startswith("DELETE")
        del self.texts[args[1]:]


class MemoryDb:
    """user_memories write path: records every write, optionally with a same-key row."""

    def __init__(self, same=None):
        self.same = same
        self.writes: list[str] = []

    def q(self):
        return self

    async def do(self, work):
        return await work()

    async def fetch(self, sql, *args):
        return []

    async def fetchrow(self, sql, *args):
        assert sql == memories._SAME
        return self.same

    async def execute(self, sql, *args):
        self.writes.append(sql)


@pytest.mark.asyncio
async def test_resident_number_is_refused():
    for number in ("내 주민번호는 900101-1234567", "9001011234567"):
        assert await memories.remember(Rows(), USER, number) == {"saved": False, "reason": "SENSITIVE"}


def test_key_ignores_spacing_punctuation_and_trailing_particles():
    assert memories._key("토스에서 일하고 싶어요.") == memories._key("토스에서  일하고 싶어")
    assert memories._key("연봉은 6천") != memories._key("연봉은 7천")


@pytest.mark.asyncio
async def test_memory_lines_fit_the_summary_budget_newest_first():
    from app.harness.memory import estimate_tokens

    db = Rows()
    db.texts = [f"{i:02d}" + "가" * (memories.TEXT_MAX - 2) for i in range(memories.PROMPT_LIMIT)]
    lines = await memories.memory_lines(db, USER)
    assert sum(len(line) for line in db.texts) >= 9_000
    assert lines == db.texts[: len(lines)] and 0 < len(lines) < memories.PROMPT_LIMIT
    assert sum(estimate_tokens(line) + 1 for line in lines) <= memories.PROMPT_TOKENS
    db.texts = ["짧은 사실"] * memories.PROMPT_LIMIT
    assert len(await memories.memory_lines(db, USER)) == memories.PROMPT_LIMIT


@pytest.mark.asyncio
async def test_remember_saves_nothing_without_a_user_or_text():
    assert await memories.remember(Rows(), "not-a-uuid", "x") == {"saved": False}
    assert await memories.remember(Rows(), USER, "   ") == {"saved": False}
    assert await memories.memory_lines(None, USER) == []


@pytest.mark.asyncio
async def test_over_long_fact_is_refused_with_a_reason_and_never_cut():
    db = MemoryDb()
    text = "가" * (memories.LIMITS["fact"] + 1)
    result = await memories.remember(db, USER, text)
    assert result == {
        "saved": False,
        "status": "too_long",
        "reason": "TOO_LONG",
        "limit": 300,
        "length": 301,
        "hint": "한 문장으로 줄여서 다시 저장해 주세요.",
    }
    assert db.writes == []


@pytest.mark.asyncio
async def test_over_long_fact_leaves_an_existing_same_key_row_untouched():
    db = MemoryDb(same={"id": uuid4(), "archived_at": None})
    result = await memories.remember(db, USER, "나" * 301)
    assert result["reason"] == "TOO_LONG"
    assert db.writes == []


@pytest.mark.asyncio
async def test_fact_at_the_limit_saves_normally():
    db = MemoryDb()
    text = "다" * memories.LIMITS["fact"]
    result = await memories.remember(db, USER, text)
    assert result["saved"] is True
    assert result["status"] == "added"
    assert result["text"] == text
    assert any(sql.startswith("INSERT INTO user_memories") for sql in db.writes)


def test_remember_tool_args_refuse_whitespace_only_text():
    from pydantic import ValidationError

    from app.harness.personal.tools import RememberArgs

    assert RememberArgs(text=" 원격 근무 ").text == " 원격 근무 "
    for blank in (" ", "\n\t ", "\u3000"):
        with pytest.raises(ValidationError):
            RememberArgs(text=blank)


def test_remember_waits_for_the_user_after_untrusted_text_in_the_run():
    assert decide(AccessMode.AUTO, Tier.SAFE_WRITE, "remember") is Decision.EXECUTE
    assert decide(AccessMode.AUTO, Tier.SAFE_WRITE, "remember", exposure=Exposure.RUN) is Decision.ASK
    assert decide(AccessMode.ALWAYS_ASK, Tier.SAFE_WRITE, "remember") is Decision.ASK


@pytest.mark.asyncio
async def test_a_personal_turn_sends_the_memories_after_the_fixed_prompt(monkeypatch):
    from langchain_core.messages import SystemMessage

    from app.framework.untrusted import as_data
    from app.harness.runtime import HarnessRuntime
    from tests.harness_fakes import CONV, USER as FAKE_USER, managed_ai, run, service
    from tests.test_thread_memory import UsageLC

    async def kept(_db, _user_id, _bot_id=None):
        return ["원격 근무를 원해요", "연봉은 6천 이상"]

    monkeypatch.setattr(memories, "memory_lines", kept)
    UsageLC.calls, UsageLC.models, UsageLC.seen = [], [], []
    runtime = HarnessRuntime(service(), model_cls=UsageLC)
    await run(runtime, {
        "text": "새 공고 찾아 줘", "user_id": FAKE_USER, "conversation_id": CONV,
        "job_id": "00000001-0000-4000-8000-000000000000", "access_mode": "AUTO",
        "ai": managed_ai(), "context": {},
    })
    sent = UsageLC.seen[-1]
    assert isinstance(sent[0], SystemMessage) and "원격 근무" not in str(sent[0].content)
    assert sent[2] == SystemMessage(content=as_data("원격 근무를 원해요\n연봉은 6천 이상", "user_memories", None))


def test_forget_memory_is_a_risky_write_after_untrusted_text():
    from app.harness.personal.tools import PERSONAL_TOOLS

    tool = next(tool for tool in PERSONAL_TOOLS if tool.name == "forget_memory")
    assert tool.tier is Tier.RISKY_WRITE
    assert decide(AccessMode.AUTO, Tier.RISKY_WRITE, "forget_memory") is Decision.ASK
    assert decide(
        AccessMode.AUTO, Tier.RISKY_WRITE, "forget_memory", exposure=Exposure.THREAD
    ) is Decision.ASK
    assert decide(
        AccessMode.BYPASS, Tier.RISKY_WRITE, "forget_memory", exposure=Exposure.RUN
    ) is Decision.ASK


@pytest.mark.asyncio
async def test_prompt_lists_topic_titles_but_never_their_bodies(monkeypatch):
    from app.harness.personal import memory_topics
    from app.harness.runtime import HarnessRuntime
    from tests.harness_fakes import CONV, USER as FAKE_USER, managed_ai, run, service
    from tests.test_thread_memory import UsageLC

    async def titles(_db, _user_id, _bot_id=None):
        return [{"slug": "career", "title": "이직 조건"}]

    async def kept(_db, _user_id, _bot_id=None):
        return []

    monkeypatch.setattr(memory_topics, "topic_titles", titles)
    monkeypatch.setattr(memories, "memory_lines", kept)
    UsageLC.calls, UsageLC.models, UsageLC.seen = [], [], []
    runtime = HarnessRuntime(service(), model_cls=UsageLC)
    await run(runtime, {
        "text": "새 공고 찾아 줘", "user_id": FAKE_USER, "conversation_id": CONV,
        "job_id": "00000001-0000-4000-8000-000000000000", "access_mode": "AUTO",
        "ai": managed_ai(), "context": {},
    })
    sent = "\n".join(str(message.content) for message in UsageLC.seen[-1])
    assert "career: 이직 조건" in sent
    assert "본문은 길고 자세해요" not in sent
