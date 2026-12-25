from uuid import uuid4

import pytest

from app.domain.access_mode import AccessMode
from app.harness.personal import memories
from app.harness.policy import Decision, Exposure, Tier, decide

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
    """user_memories write path: records every write, optionally with a same-key/active row."""

    def __init__(self, same=None, active=None):
        self.same = same
        self.active = active or []
        self.writes: list[str] = []
        self.args: list[tuple] = []

    def q(self):
        return self

    async def do(self, work):
        return await work()

    async def fetch(self, sql, *args):
        if sql == memories._ACTIVE:
            return self.active
        return []

    async def fetchval(self, sql, *args):
        # The memory switch is on and nothing was deleted before.
        return "user_consents" in sql

    async def fetchrow(self, sql, *args):
        assert sql == memories._SAME
        return self.same

    async def execute(self, sql, *args):
        self.writes.append(sql)
        self.args.append(args)


class ForgetDb:
    """One row for forget: its kind, and the DELETE/tombstone writes."""

    def __init__(self, kind):
        self.kind = kind
        self.writes: list[str] = []

    def q(self):
        return self

    async def do(self, work):
        return await work()

    async def fetchval(self, sql, *args):
        assert sql.startswith("SELECT kind FROM user_memories")
        return self.kind

    async def fetchrow(self, sql, *args):
        assert sql.startswith("DELETE FROM user_memories")
        self.writes.append(sql)
        if self.kind is None:
            return None
        return {"id": args[0], "bot_id": None, "text": "토스에서 일하고 싶어요"}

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


@pytest.mark.asyncio
async def test_a_protected_memory_is_not_rewritten_without_the_users_own_request():
    memory_id = uuid4()
    db = MemoryDb(active=[{
        "id": memory_id, "text": "이직은 내가 결정해", "kind": "rule", "sim": 0.9,
    }])
    result = await memories.remember(db, USER, "이직은 내가 정해", user_request=False)
    assert result == {
        "saved": False,
        "status": "protected",
        "reason": "USER_ONLY",
        "memory_id": str(memory_id),
        "hint": memories.PROTECTED_HINT,
    }
    assert db.writes == []


@pytest.mark.asyncio
async def test_a_protected_memory_with_the_same_text_is_not_touched_without_a_user_request():
    memory_id = uuid4()
    db = MemoryDb(same={"id": memory_id, "archived_at": None, "kind": "preference"})
    result = await memories.remember(db, USER, "원격 근무를 선호해", user_request=False)
    assert result["status"] == "protected"
    assert result["memory_id"] == str(memory_id)
    assert db.writes == []


@pytest.mark.asyncio
async def test_a_protected_memory_is_rewritten_on_the_users_own_request():
    memory_id = uuid4()
    db = MemoryDb(active=[{
        "id": memory_id, "text": "이직은 내가 결정해", "kind": "rule", "sim": 0.9,
    }])
    result = await memories.remember(db, USER, "이직은 내가 정해", user_request=True)
    assert result["saved"] is True and result["status"] == "refreshed"
    assert result["memory_id"] == str(memory_id)
    assert memories._REWRITE in db.writes


@pytest.mark.asyncio
async def test_a_new_decision_memory_saves_with_decision_kind():
    db = MemoryDb()
    result = await memories.remember(db, USER, "퇴사 시기는 내가 정해", kind="decision")
    assert result["saved"] is True and result["status"] == "added"
    insert = next(
        args
        for sql, args in zip(db.writes, db.args, strict=True)
        if sql.startswith("INSERT INTO user_memories")
    )
    assert insert[4] == "decision"


@pytest.mark.asyncio
async def test_forget_of_a_rule_needs_the_users_own_request():
    db = ForgetDb("rule")
    result = await memories.forget(db, USER, uuid4(), user_request=False)
    assert result == {
        "forgotten": False,
        "reason": "USER_ONLY",
        "hint": memories.PROTECTED_HINT,
    }
    assert db.writes == []


@pytest.mark.asyncio
async def test_forget_of_a_fact_does_not_need_the_users_own_request():
    memory_id = uuid4()
    db = ForgetDb("fact")
    result = await memories.forget(db, USER, memory_id, user_request=False)
    assert result == {"forgotten": True, "memory_id": str(memory_id)}
    assert any(sql.startswith("DELETE FROM user_memories") for sql in db.writes)


def test_remember_tool_args_refuse_whitespace_only_text():
    from pydantic import ValidationError

    from app.harness.personal.tool_args import RememberArgs

    assert RememberArgs(text=" 원격 근무 ").text == " 원격 근무 "
    for blank in (" ", "\n\t ", "\u3000"):
        with pytest.raises(ValidationError):
            RememberArgs(text=blank)


def test_remember_waits_for_the_user_after_untrusted_text_in_the_run():
    assert decide(AccessMode.AUTO, Tier.SAFE_WRITE, "remember") is Decision.EXECUTE
    assert decide(AccessMode.AUTO, Tier.SAFE_WRITE, "remember", exposure=Exposure.RUN) is Decision.ASK
    assert decide(AccessMode.ALWAYS_ASK, Tier.SAFE_WRITE, "remember") is Decision.ASK


def _tool_ctx(**overrides):
    from app.harness.tools import ToolContext

    values = {
        "user_id": str(USER),
        "company_id": None,
        "conversation_id": str(uuid4()),
        "job_id": str(uuid4()),
        "tool_call_id": "call-1",
        "db": None,
        "core": None,
    }
    values.update(overrides)
    return ToolContext(**values)


@pytest.mark.asyncio
async def test_remember_tool_marks_only_a_user_turn_without_untrusted_text_as_a_user_request(
    monkeypatch,
):
    from app.harness.personal import tool_args
    from app.harness.personal import tools as personal_tools

    seen = {}

    async def fake_remember(_db, _user_id, _text, **kwargs):
        seen.update(kwargs)
        return {"saved": False}

    monkeypatch.setattr(memories, "remember", fake_remember)
    args = tool_args.RememberArgs(text="퇴사 시기는 내가 정해", kind="decision")

    await personal_tools._remember(_tool_ctx(exposure=Exposure.RUN), args)
    assert seen["user_request"] is False
    await personal_tools._remember(_tool_ctx(origin="routine"), args)
    assert seen["user_request"] is False
    await personal_tools._remember(_tool_ctx(), args)
    assert seen["user_request"] is True


@pytest.mark.asyncio
async def test_forget_tool_marks_only_a_user_turn_without_untrusted_text_as_a_user_request(
    monkeypatch,
):
    from app.harness.personal import tool_args
    from app.harness.personal import tools as personal_tools

    seen = {}

    async def fake_forget(_db, _user_id, _memory_id, **kwargs):
        seen.update(kwargs)
        return {"forgotten": False}

    monkeypatch.setattr(memories, "forget", fake_forget)
    args = tool_args.ForgetMemoryArgs(memory_id=uuid4())

    await personal_tools._forget_memory(_tool_ctx(exposure=Exposure.THREAD), args)
    assert seen["user_request"] is False
    await personal_tools._forget_memory(_tool_ctx(), args)
    assert seen["user_request"] is True


@pytest.mark.asyncio
async def test_a_personal_turn_sends_the_memories_after_the_fixed_prompt(monkeypatch):
    from langchain_core.messages import SystemMessage

    from app.framework.untrusted import as_data
    from app.harness.runtime import HarnessRuntime
    from tests.harness_fakes import CONV, managed_ai, run, service
    from tests.harness_fakes import USER as FAKE_USER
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
    from tests.harness_fakes import CONV, managed_ai, run, service
    from tests.harness_fakes import USER as FAKE_USER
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
