from __future__ import annotations

import json
from types import SimpleNamespace

from langchain_core.messages import AIMessage

_GAP = {"gap": "Kotlin", "posting_requirement": "Kotlin 경험", "action": "프로젝트에 적용"}


def test_parsed_accepts_an_object_and_rejects_a_top_level_array():
    from app.harness.personal.resume.phase_model import _parsed

    assert _parsed(AIMessage(content=json.dumps(_GAP))) == _GAP
    assert _parsed(AIMessage(content=json.dumps([_GAP]))) is None
    assert _parsed([_GAP]) is None
    assert _parsed(AIMessage(content=json.dumps({"gaps": [_GAP]}))) == {"gaps": [_GAP]}


def test_reply_never_renders_json_looking_text():
    from app.harness.personal.resume.closing import _PHASE_DONE, _reply

    assert _reply("strategy", {"text": json.dumps([_GAP])}) == _PHASE_DONE["strategy"]
    assert _reply("strategy", {"text": json.dumps(_GAP)}) == _PHASE_DONE["strategy"]
    assert _reply("strategy", {"message": "전략을 세웠어요"}) == "전략을 세웠어요"


async def test_output_retries_a_non_object_phase_answer_then_falls_back():
    from app.harness.personal.resume.phase_model import _output

    class Model:
        def __init__(self, replies):
            self.replies = list(replies)
            self.calls = 0

        async def ainvoke(self, messages, **kwargs):
            self.calls += 1
            return AIMessage(content=self.replies.pop(0))

    model = Model([json.dumps([_GAP]), json.dumps([_GAP])])
    out = await _output(model, "strategy", {"inputs": {}}, SimpleNamespace(db=None))
    assert out == {"summary": "strategy"}
    assert model.calls == 2

    flaky = Model([json.dumps([_GAP]), json.dumps({"message": "전략", "sections": []})])
    out = await _output(flaky, "strategy", {"inputs": {}}, SimpleNamespace(db=None))
    assert out == {"message": "전략", "sections": []}
    assert flaky.calls == 2


