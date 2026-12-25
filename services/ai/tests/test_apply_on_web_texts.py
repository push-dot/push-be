"""While applying is web-only, no text says that the Bot applies (APPLY_ON_WEB_ONLY)."""

from __future__ import annotations

import pytest
from langchain_core.messages import AIMessage, SystemMessage
from langgraph.checkpoint.memory import MemorySaver

from app.domain.ui_text import english_text
from app.harness.graph import build_harness_graph
from app.harness.personal import prompt
from app.harness.personal.reading_tools import _read_guide
from app.harness.personal.tool_args import ReadGuideArgs
from app.harness.tools import ToolContext
from tests.fakes import ScriptedChat
from tests.test_harness_graph import _config, _events, _input, _spec
from tests.test_harness_runtime import _TONE_GATE, _gate_turn

POSTING = "21212121-2121-4121-8121-212121212121"
# What the prompt and the guide say today where the Bot applies.
BOT_APPLIES = (
    "apply_to_posting", "지원하기와 제안 수락", "지원하기, 제안 수락", "지원, 제안 수락",
    "그 공고에 지원할 때는", '"지원하기"', "지원, 제출", "지원서나", "항상 사용자 승인을 받아요",
)


@pytest.mark.parametrize(("switch", "label"), [
    ("true", "원티드 공고에서 지원하기"), ("false", "원티드에 바로 지원하기")])
def test_the_button_says_where_applying_happens(monkeypatch, switch, label):
    from app.harness.personal.resume.closing import _apply_fields

    monkeypatch.setenv("APPLY_ON_WEB_ONLY", switch)
    fields = _apply_fields({"inputs": {"posting": {"company": "원티드"}}}, None)
    assert fields["actions"] == [{"id": "apply", "label": label}]
    assert english_text(label) == (
        "Apply on the 원티드 posting" if switch == "true" else "Apply to 원티드 now")


@pytest.mark.parametrize("site_writes", ["on", "off"])
def test_no_line_of_the_prompt_says_the_bot_applies(monkeypatch, site_writes):
    monkeypatch.setattr(prompt, "site_writes_off", lambda: site_writes == "off")
    monkeypatch.setenv("APPLY_ON_WEB_ONLY", "true")
    text = prompt.fixed_prompt()
    assert [phrase for phrase in BOT_APPLIES if phrase in text] == []
    assert "apply_link로 공고 링크를 받아" in text


def test_with_the_switch_off_the_rules_are_the_file_as_written(monkeypatch):
    from pathlib import Path

    monkeypatch.setattr(prompt, "site_writes_off", lambda: False)
    monkeypatch.delenv("APPLY_ON_WEB_ONLY", raising=False)
    written = Path(prompt.__file__).with_name("prompt.md").read_text(encoding="utf-8").strip()
    dropped = {prompt.WEB_IDENTITY, prompt.PLAN_WEB, prompt.BILLING_WEB}
    assert prompt._rules() == "\n".join(
        line for line in written.splitlines() if line not in dropped)
    # Each replaced part is still in the file: a reworded line would keep naming applying.
    for start, changes in prompt._WEB_APPLY.items():
        [line] = [line for line in written.splitlines() if line.startswith(start)]
        assert all(part in line for part, _ in changes), start


@pytest.mark.parametrize("switch", ["true", "false"])
async def test_the_job_guide_opens_no_apply_tool_while_web_only(monkeypatch, switch):
    monkeypatch.setenv("APPLY_ON_WEB_ONLY", switch)
    ctx = ToolContext.__new__(ToolContext)
    object.__setattr__(ctx, "read_guides", set())
    guide = await _read_guide(ctx, ReadGuideArgs(name="job_search"))
    if switch == "false":
        assert guide["tools"] == ["apply_to_posting"]
        assert "지원은 apply_to_posting으로" in guide["text"]
        return
    assert guide["tools"] == []
    assert [phrase for phrase in BOT_APPLIES if phrase in guide["text"]] == []
    assert "apply_link로 공고 링크를 주고, 지원은 사용자가 웹에서 직접 해요." in guide["text"]


@pytest.mark.parametrize("switch", ["true", "false"])
async def test_the_documents_guide_says_nothing_of_applying_while_web_only(monkeypatch, switch):
    from pathlib import Path

    from app.harness.personal import reading_tools, tools

    monkeypatch.setenv("APPLY_ON_WEB_ONLY", switch)
    ctx = ToolContext.__new__(ToolContext)
    object.__setattr__(ctx, "read_guides", set())
    guide = await _read_guide(ctx, ReadGuideArgs(name="documents"))
    written = (Path(tools.__file__).parents[1] / "guides" / "documents.md").read_text("utf-8")
    written = reading_tools.GUIDE_TOOLS_LINE.sub("", written, count=1)
    sentence = " 그 공고에 지원할 때는 공고용 사본을 document_ids로 넣어요."
    assert sentence in written
    assert guide["text"] == (written.replace(sentence, "") if switch == "true" else written)


def _notes(messages) -> list:
    return [m.content for m in messages
            if isinstance(m, SystemMessage) and "서류를 맞춘 공고" in m.content]


@pytest.mark.parametrize("switch", ["true", "false"])
async def test_the_turn_after_a_finished_document_knows_its_posting(monkeypatch, switch):
    from app.harness.personal.resume import graph as resume_graph

    class FakeFlow:
        async def astream(self, child, config, stream_mode=None):
            yield "values", {**child, "status": "done", "reply": "다 만들었어요.",
                             "reply_job": "job-1"}

    monkeypatch.setenv("APPLY_ON_WEB_ONLY", switch)
    monkeypatch.setattr(resume_graph, "build_resume_graph", lambda *a, **k: FakeFlow())
    model = ScriptedChat([{"content": "네"}])
    graph = build_harness_graph(_spec([]), MemorySaver(), model=model, db=None, core=None)
    await _events(graph, {**_input("AUTO"), "resume": {
        "status": "active", "phase": "feedback",
        "inputs": {"postingId": POSTING, "posting": {"company": "원티드"}}}})
    events = await _events(graph, _input("AUTO", "바로 지원해 줘"))

    [*notes] = _notes(model.seen[-1])
    if switch == "false":
        assert notes == []
        return
    assert len(notes) == 1 and f"posting_id {POSTING}" in notes[0] and "원티드" in notes[0]
    # Nothing the person reads holds it: no token, no reply, no message of the thread.
    assert POSTING not in str(events)
    kept = (await graph.aget_state(_config())).values["messages"]
    assert all(POSTING not in str(m.content) for m in kept if isinstance(m, AIMessage))


@pytest.mark.parametrize(("resume", "said", "unsaid"), [
    ({"inputs": {"pages": {"https://github.com/me": "x", "https://jobs.example/1": "공고"}},
      "analysis": {"jobs": {"company": "원티드"}}}, "https://jobs.example/1", "github.com"),
    ({"inputs": {"posting": {"company": "원티드", "url": "https://jobs.example/2"}}},
     "https://jobs.example/2", "posting_id"),
    ({"inputs": {}, "analysis": {"jobs": [{"company": "원티드"}]}},
     "공고를 본 곳에서 직접 지원하면 된다고", "원문 주소를 알려"),
])
def test_a_posting_that_is_not_on_push_gives_its_address_or_says_where(
        monkeypatch, resume, said, unsaid):
    monkeypatch.setenv("APPLY_ON_WEB_ONLY", "true")
    note = prompt.made_for_note(resume) or ""
    assert said in note and unsaid not in note


@pytest.mark.parametrize("resume", [
    {}, {"status": "cancelled"}, {"inputs": {"postingId": "nonsense", "pages": {}}}])
def test_no_posting_no_note(monkeypatch, resume):
    monkeypatch.setenv("APPLY_ON_WEB_ONLY", "true")
    assert prompt.made_for_note(resume) is None


async def test_the_tap_that_closes_a_waiting_card_still_knows_the_posting(monkeypatch):
    monkeypatch.setenv("APPLY_ON_WEB_ONLY", "true")
    state, *_rest = await _gate_turn(
        monkeypatch, waiting=_TONE_GATE,
        resume={"status": "active", "phase": "tone", "inputs": {"postingId": POSTING}},
        text="바로 지원해 줘", answer="OTHER")
    assert state is not None and state["resume"] == {"status": "cancelled"}
    assert len(_notes(state["messages"])) == 1
