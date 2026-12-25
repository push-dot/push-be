from __future__ import annotations

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from app.framework.tokens import estimate_tokens
from app.framework.untrusted import as_data
from app.harness.tool_results import TURN_BUDGET, message_text, shorten_tool_results


def _apply(messages, replacements):
    by_id = {message.id: message for message in replacements}
    return [by_id.get(getattr(message, "id", None), message) for message in messages]


def test_as_data_caps_at_6000_tokens_on_a_paragraph_boundary():
    parts = ["가" * 2_000] * 14 + ["가" * 1_972]
    text = "\n\n".join(parts)
    assert len(text) == 30_000
    block = as_data(text, "doc")
    assert block.startswith('<data source="doc">\n')
    assert block.endswith("</data>")
    assert block.count("<data") == 1
    assert block.count("</data>") == 1
    inner = block[len('<data source="doc">\n') : -len("\n</data>")]
    assert estimate_tokens(inner) <= 6_000
    body, _, suffix = inner.partition("\n…(길이")
    assert body.endswith("\n\n"), "cut is on a paragraph boundary"
    assert suffix.startswith(" 제한으로 잘림, 원문 30000자)")


def test_tool_results_stay_within_the_turn_budget_and_keep_boundaries():
    tool_messages = [
        ToolMessage(
            content=as_data("가" * 20_000, f"tool{i}"),
            tool_call_id=f"c{i}",
            id=f"t{i}",
        )
        for i in range(5)
    ]
    human = HumanMessage(content="사용자 메시지는 그대로 둔다", id="h1")
    system = SystemMessage(content="시스템 메시지도 그대로 둔다", id="s1")
    approval = AIMessage(content="승인 카드 내용도 그대로 둔다", id="a1")
    messages = [system, human, approval, *tool_messages]

    replaced = shorten_tool_results(messages)
    assert replaced, "the oldest tool results are shortened"
    final = _apply(messages, replaced)

    assert sum(estimate_tokens(message_text(m)) for m in final) <= TURN_BUDGET
    assert (
        sum(estimate_tokens(message_text(m)) for m in final if isinstance(m, ToolMessage))
        <= TURN_BUDGET
    )
    for message in final:
        if isinstance(message, ToolMessage):
            assert message.content.count("<data") == message.content.count("</data>") == 1
            assert message.content.endswith("</data>")
    assert final[0].content == system.content
    assert final[1].content == human.content
    assert final[2].content == approval.content
    assert shorten_tool_results(final) == []
