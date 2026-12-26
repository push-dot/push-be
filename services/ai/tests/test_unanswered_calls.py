from __future__ import annotations

from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from app.harness.compaction_plan import drop_unanswered_calls


def _call(name: str, call_id: str) -> dict:
    return {"name": name, "args": {}, "id": call_id, "type": "tool_call"}


def test_an_early_call_without_a_result_is_dropped_from_the_copy():
    messages = [
        HumanMessage(content="hi"),
        AIMessage(content="", tool_calls=[_call("a", "c1"), _call("b", "c2")]),
        ToolMessage(content="{}", tool_call_id="c1"),
    ]
    kept = drop_unanswered_calls(messages)
    assert kept is not messages
    assert [call["id"] for call in kept[1].tool_calls] == ["c1"]
    assert kept[0] is messages[0] and kept[2] is messages[2]
    assert [call["id"] for call in messages[1].tool_calls] == ["c1", "c2"]


def test_an_ai_message_with_only_unanswered_calls_and_no_text_is_dropped():
    messages = [
        AIMessage(content="", tool_calls=[_call("a", "c1")]),
        HumanMessage(content="next"),
    ]
    assert drop_unanswered_calls(messages) == [messages[1]]


def test_nothing_unanswered_returns_the_same_list():
    messages = [
        HumanMessage(content="hi"),
        AIMessage(content="", tool_calls=[_call("a", "c1")]),
        ToolMessage(content="{}", tool_call_id="c1"),
        AIMessage(content="done"),
    ]
    assert drop_unanswered_calls(messages) is messages


def test_raw_tool_calls_in_additional_kwargs_are_filtered_too():
    message = AIMessage(
        content="",
        tool_calls=[_call("a", "c1"), _call("b", "c2")],
        additional_kwargs={"tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "a", "arguments": "{}"}},
            {"id": "c2", "type": "function", "function": {"name": "b", "arguments": "{}"}},
        ]},
    )
    kept = drop_unanswered_calls([message, ToolMessage(content="{}", tool_call_id="c1")])
    assert [call["id"] for call in kept[0].tool_calls] == ["c1"]
    assert [call["id"] for call in kept[0].additional_kwargs["tool_calls"]] == ["c1"]
