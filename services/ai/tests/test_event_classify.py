from __future__ import annotations

from app.harness.personal.event_classify import parse_decisions


def test_decisions_keep_known_ids_and_drop_bad_values():
    raw = {
        "decisions": {
            "gmail:1": {"wake": True, "title": "면접 안내", "reason": "면접 일정이 있어요"},
            "gmail:2": {"wake": False, "title": "광고"},
            "gmail:3": {"wake": "yes"},
            "unknown": {"wake": True},
        }
    }
    assert parse_decisions(raw, {"gmail:1", "gmail:2", "gmail:3"}) == {
        "gmail:1": {"wake": True, "title": "면접 안내", "reason": "면접 일정이 있어요"},
        "gmail:2": {"wake": False, "title": "광고", "reason": ""},
    }


def test_decisions_accept_the_list_shape():
    raw = {"results": [
        {"id": "email:1", "wake": True, "title": "서류 결과"},
        {"id": "email:2", "wake": False},
    ]}
    assert parse_decisions(raw, {"email:1", "email:2"}) == {
        "email:1": {"wake": True, "title": "서류 결과", "reason": ""},
        "email:2": {"wake": False, "title": "", "reason": ""},
    }
