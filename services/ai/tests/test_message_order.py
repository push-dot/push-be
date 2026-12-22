from __future__ import annotations

from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from app.harness.message_order import provider_order


def _call(call_id: str, name: str = "read") -> dict:
    return {"name": name, "args": {}, "id": call_id, "type": "tool_call"}


def _ai(*call_ids: str) -> AIMessage:
    return AIMessage(content="", tool_calls=[_call(call_id) for call_id in call_ids])


def _result(call_id: str, text: str = "{}") -> ToolMessage:
    return ToolMessage(content=text, tool_call_id=call_id)


def _not_run(call_id: str) -> ToolMessage:
    return ToolMessage(content='{"error": "NOT_RUN"}', tool_call_id=call_id)


def test_an_already_ordered_list_is_equal_and_the_input_is_untouched():
    messages = [
        HumanMessage(content="hi"),
        _ai("a", "b"),
        _result("a"),
        _result("b"),
        AIMessage(content="done"),
    ]
    before = list(messages)

    assert provider_order(messages) == before
    assert messages == before


def test_a_missing_result_is_filled_with_not_run():
    messages = [_ai("a", "b"), _result("a")]

    assert provider_order(messages) == [_ai("a", "b"), _result("a"), _not_run("b")]


def test_a_late_result_moves_up_to_its_call():
    answer = AIMessage(content="answered")
    messages = [_ai("a", "b"), answer, _result("a"), _result("b")]

    assert provider_order(messages) == [_ai("a", "b"), _result("a"), _result("b"), answer]


def test_a_duplicate_result_keeps_the_first():
    messages = [_ai("a"), _result("a", "first"), _result("a", "second")]

    assert provider_order(messages) == [_ai("a"), _result("a", "first")]


def test_an_orphan_result_is_left_out():
    messages = [_ai("a"), _result("other"), _result("a")]

    assert provider_order(messages) == [_ai("a"), _result("a")]


def test_two_assistant_messages_with_calls_keep_their_own_results():
    first, second = _ai("a"), _ai("b")
    messages = [first, second, _result("b"), _result("a")]

    assert provider_order(messages) == [first, _result("a"), second, _result("b")]
