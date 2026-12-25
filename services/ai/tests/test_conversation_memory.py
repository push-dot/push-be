from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage, HumanMessage

from app.harness.personal import conversation_memory as cm


def test_turn_text_pairs_the_question_with_the_reply_and_caps_both():
    assert (
        cm.turn_text("  공고  찾아줘 ", "세 곳을\n찾았어요")
        == "사용자: 공고 찾아줘\nBot: 세 곳을 찾았어요"
    )
    assert cm.turn_text("", "답만") == ""
    assert cm.turn_text("질문만", "  ") == ""
    long = cm.turn_text("가" * 5000, "나" * 5000)
    assert len(long) == cm.TEXT_MAX and long.startswith("사용자: " + "가" * cm.USER_MAX + "\nBot: ")


def test_budget_keeps_whole_turns_until_the_token_budget():
    turn = "가" * 500
    kept = cm._budget([turn] * 10)
    assert kept and len(kept) < 10 and all(text == turn for text in kept)


@pytest.mark.asyncio
async def test_recall_lines_asks_with_the_latest_user_text_and_the_thread_mode(monkeypatch):
    seen = {}

    async def recall(db, embedder, user_id, conversation_id, query, *, project=False, allowed=False):
        seen.update(query=query, project=project, conversation_id=conversation_id)
        return ["사용자: a\nBot: b"]

    monkeypatch.setattr(cm, "recall", recall)
    monkeypatch.setattr(cm, "shared_embedder", lambda: object())
    cid = uuid4()
    state = {
        "user_id": uuid4(),
        "conversation_id": cid,
        "resume": {"work_mode": "experience_blueprint"},
        "messages": [
            HumanMessage(content="첫 질문"),
            AIMessage(content="답"),
            HumanMessage(content="둘째 질문"),
        ],
    }
    assert await cm.recall_lines(object(), state) == ["사용자: a\nBot: b"]
    assert seen == {"query": "둘째 질문", "project": True, "conversation_id": cid}


@pytest.mark.asyncio
async def test_a_failed_recall_leaves_the_turn_without_past_conversations(monkeypatch):
    async def broken(*args, **kwargs):
        raise ConnectionError("embed down")

    monkeypatch.setattr(cm, "recall", broken)
    monkeypatch.setattr(cm, "shared_embedder", lambda: object())
    assert await cm.recall_lines(object(), {"messages": [HumanMessage(content="q")]}) == []


@pytest.mark.asyncio
async def test_no_user_or_thread_reads_nothing():
    class Db:
        def q(self):
            raise AssertionError("no query without a user and a thread")

    assert await cm.recall(Db(), object(), None, uuid4(), "q") == []
    assert await cm.recall(Db(), object(), uuid4(), None, "q") == []
    assert not await cm.remember_turn(Db(), object(), uuid4(), uuid4(), uuid4(), "", "답")


@pytest.mark.asyncio
async def test_a_personal_turn_sends_recalled_turns_and_saves_its_own(monkeypatch):
    from langchain_core.messages import SystemMessage

    from app.framework.untrusted import as_data
    from app.harness.personal import memories
    from app.harness.runtime import HarnessRuntime
    from app.harness.runtime_state import _stable_ids
    from tests.harness_fakes import CONV, USER, managed_ai, run, service
    from tests.test_thread_memory import UsageLC

    async def recalled(_db, state):
        assert str(state["user_id"]) == str(USER)
        return ["사용자: 백엔드 공고\nBot: 세 곳이에요"]

    async def kept(_db, _user_id, _bot_id=None):
        return ["원격 근무를 원해요"]

    saved = []

    async def remember(db, embedder, user_id, conversation_id, message_id, user_text, reply):
        saved.append((user_id, conversation_id, message_id, user_text, reply))
        return True

    monkeypatch.setattr(cm, "recall_lines", recalled)
    monkeypatch.setattr(cm, "remember_turn", remember)
    monkeypatch.setattr(cm, "shared_embedder", lambda: object())
    monkeypatch.setattr(memories, "memory_lines", kept)
    UsageLC.calls, UsageLC.models, UsageLC.seen = [], [], []
    job = "00000002-0000-4000-8000-000000000000"
    await run(
        HarnessRuntime(service(), model_cls=UsageLC),
        {
            "text": "그 공고 다시",
            "user_id": USER,
            "conversation_id": CONV,
            "job_id": job,
            "access_mode": "AUTO",
            "ai": managed_ai(),
            "context": {},
        },
    )
    sent = UsageLC.seen[-1]
    past = cm.PAST_NOTE + as_data(
        "사용자: 백엔드 공고\nBot: 세 곳이에요", "past_conversations", None
    )
    assert sent[2] == SystemMessage(content=past)
    assert sent[3] == SystemMessage(content=as_data("원격 근무를 원해요", "user_memories", None))
    assert saved == [(USER, CONV, _stable_ids(job)[1], "그 공고 다시", "기억한 사실만 답해요.")]


@pytest.mark.asyncio
async def test_the_api_embedder_turns_conversation_memory_off(monkeypatch):
    async def never(*args, **kwargs):
        raise AssertionError("no text leaves for the API embedder")

    monkeypatch.setattr(cm, "recall", never)
    monkeypatch.setenv("EMBEDDING_PROVIDER", "api")
    assert not cm.self_hosted()
    assert await cm.recall_lines(object(), {"messages": [HumanMessage(content="q")]}) == []
    monkeypatch.setenv("EMBEDDING_PROVIDER", "")
    assert cm.self_hosted()
