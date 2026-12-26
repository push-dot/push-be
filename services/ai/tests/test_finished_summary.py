from app.harness.personal.tools import PERSONAL_TOOLS
from app.harness.policy import Tier
from app.harness.status import tool_status
from app.harness.tense import finished_summary
from app.harness.tool_events import _tool_event


def test_finished_summary_uses_past_tense_for_a_plain_yo_verb():
    cases = {
        "서류 내용을 봐요": "서류 내용을 봤어요",
        "저장한 공고를 봐요": "저장한 공고를 봤어요",
        "example.com 페이지를 읽어요": "example.com 페이지를 읽었어요",
        "공고를 저장해요": "공고를 저장했어요",
        "새 서류 작성을 시작해요": "새 서류 작성을 시작했어요",
        "이 공고에 지원해요": "이 공고에 지원했어요",
        "Gmail 메일을 읽어요": "Gmail 메일을 읽었어요",
        "이 내용을 기억해요": "이 내용을 기억했어요",
        "확인을 기다리고 있어요": "확인을 기다리고 있었어요",
        "찾아요": "찾았어요",
        "닫아요": "닫았어요",
        "": "",
    }
    for present, past in cases.items():
        assert finished_summary(present) == past


def test_tool_event_summary_is_past_tense_only_when_ok():
    ok = _tool_event("get_document", "ok", "서류 내용을 봐요", "READ")
    assert ok["summary"] == "서류 내용을 봤어요"
    assert ok["label"] == tool_status("get_document")
    for state in ("run", "wait", "err"):
        event = _tool_event("get_document", state, "서류 내용을 봐요", "READ")
        assert event["summary"] == "서류 내용을 봐요"
        assert event["label"] == tool_status("get_document")


def test_every_personal_tool_summary_can_finish():
    checked = 0
    for spec in PERSONAL_TOOLS:
        if spec.tier not in (Tier.READ, Tier.SAFE_WRITE):
            continue
        text = spec.summarize(None)
        if not text.endswith("요"):
            continue
        previous = text[-2]
        offset = ord(previous) - 0xAC00
        if previous in "에예세" or not 0 <= offset < 11172 or offset % 28 != 0:
            continue
        assert finished_summary(text) != text, spec.name
        checked += 1
    assert checked > 0
