import json
import re

import pytest

from app.domain.a2ui import to_a2ui
from app.domain.ui_text import english, english_text
from app.harness import status
from app.harness.personal.resume import closing, gates
from app.harness.personal.resume.progress_closing import craft_text, done_summary, verify_text
from app.harness.personal.resume.progress_fit import fit_card
from app.harness.personal.tool_core import CARD_LABEL
from app.harness.reply_lang import message_lang

HANGUL = re.compile("[가-힣]")


def _korean(value) -> list[str]:
    return HANGUL.findall(json.dumps(value, ensure_ascii=False))


@pytest.mark.parametrize("phase", sorted(gates._GATES))
def test_every_resume_card_is_english_on_both_surface_versions(phase):
    card = gates._choice({"conversation_id": "c", "job_id": "j"}, phase, auto=False)
    for version in ("v0.9.1", "1.0"):
        drawn = to_a2ui("choice", {**card, "lang": "en"}, None, version)
        assert not _korean(drawn), drawn
        assert to_a2ui("choice", {**card, "lang": "ko"}, None, version) == to_a2ui(
            "choice", card, None, version
        )


def test_every_status_line_and_phase_reply_is_english():
    lines = [
        status.THINKING,
        status.WORKING,
        *status.WAITING.values(),
        *status.STEPS,
        *CARD_LABEL.values(),
        *closing._PHASE_DONE.values(),
    ]
    company_only = re.compile(
        "우리 공고|지원자|인재|회사 정보|회사 글|공고 초안|공고를 게시|게시한 공고|마감|공고 작성"
        "|첨부 서류를"
    )
    lines += [line for line in status.TOOL_STATUS.values() if not company_only.search(line)]
    assert [line for line in lines if HANGUL.search(english_text(line))] == []


@pytest.mark.parametrize(
    ("korean", "english"),
    [
        ("Google 캘린더에 일정 추가", "Add to Google Calendar"),
        ("Google 캘린더에 일정을 추가해요", "Add an event to Google Calendar"),
        ("Google 캘린더에 일정을 추가하는 중", "Adding the event to Google Calendar"),
        ("Notion 페이지 가져오기", "Import a Notion page"),
        ("Notion 페이지를 자료로 가져와요", "Import a Notion page"),
        ("Notion 페이지를 자료로 가져오는 중", "Importing the Notion page"),
    ],
)
def test_google_event_tool_text_is_english(korean, english):
    assert english_text(korean) == english


def test_composed_text_is_english():
    fit = fit_card(
        {"fitScore": 6.2, "parts": {"techStack": 9, "keyword": 2, "domain": 3}}, ["React"], "", []
    )
    texts = [
        to_a2ui("fit", {**fit, "sid": "s", "lang": "en"}),
        english(done_summary("external", 5.0, 6.2, [])),
        english_text(craft_text(1, ["Added metrics"], "doc") or ""),
        english_text(verify_text([{"rule": "unsupported_number", "detail": "30%"}])),
        english_text("github.com 페이지를 읽었어요"),
        english_text("5.0 → 6.0 · React, Next을 경력 문장에 넣었어요"),
    ]
    assert not _korean(texts), texts


def test_text_outside_the_table_and_the_users_own_words_stay():
    assert english_text("토스에서 결제 화면을 만들었습니다") == "토스에서 결제 화면을 만들었습니다"
    assert english({"id": "다음", "lines": ["경력"]}) == {"id": "다음", "lines": ["경력"]}


@pytest.mark.parametrize(
    ("text", "lang"),
    [
        ("Plan a small project that shows Customer support chatbot side project", "en"),
        ("Apply to 토스 frontend role", "en"),
        ("Frontend Engineer React 써줘", "ko"),
        ("이력서 써줘", "ko"),
        ("https://example.com/jobs/1", None),
        ("Kakao", None),
        ("👍", None),
    ],
)
def test_message_language(text, lang):
    assert message_lang(text) == lang
