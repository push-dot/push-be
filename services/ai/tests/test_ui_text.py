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


@pytest.mark.parametrize(
    ("korean", "english"),
    [
        ("같은 근거로 이력서도 만들 수 있어요. 원하면 말해 주세요.",
         "I can also make a resume from the same material. Just ask."),
        ("같은 근거로 포트폴리오도 만들 수 있어요. 원하면 말해 주세요.",
         "I can also make a portfolio from the same material. Just ask."),
        ("같은 근거로 자기소개서도 만들 수 있어요. 원하면 말해 주세요.",
         "I can also make a cover letter from the same material. Just ask."),
        ("같은 근거로 이력서, 포트폴리오도 만들 수 있어요. 원하면 말해 주세요.",
         "I can also make a resume or a portfolio from the same material. Just ask."),
        ("같은 근거로 이력서, 자기소개서도 만들 수 있어요. 원하면 말해 주세요.",
         "I can also make a resume or a cover letter from the same material. Just ask."),
        ("같은 근거로 포트폴리오, 자기소개서도 만들 수 있어요. 원하면 말해 주세요.",
         "I can also make a portfolio or a cover letter from the same material. Just ask."),
    ],
)
def test_an_offer_names_each_document(korean, english):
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


def test_the_remaining_server_lines_are_english():
    from app.domain.ui_text import in_lang, text_lang
    from app.harness.personal.site_submit import _SUBMIT_NOTES
    from app.ingest.web_browser import RENDER_LIMIT_REASON
    from app.ingest.web_robots import ROBOTS_REASON

    lines = [
        ("그만하기", "Stop"),
        ("읽지 못했어요", "Couldn't read it"),
        ("찾은 것 3개", "Found 3"),
        ("경력 근거를 읽어요", "Read your experience"),
        ("회사 자료를 읽어요", "Read the company material"),
        ("면접 답변을 근거와 대조해요", "Check the interview answers against your documents"),
        ("제출하지 않았어요.", "Not submitted."),
        ("열린 사이트가 없어요.", "No site is open."),
        ("누를 버튼을 찾지 못했어요.", "Couldn't find the button."),
        ("이 버튼은 사용자가 사이트에서 직접 눌러야 해요.", "You need to press this button on the site yourself."),
        ("승인 카드 뒤에 페이지나 입력값이 달라져서 누르지 않았어요.", "The page or the entries changed after you approved, so I didn't press it."),
        ("사이트를 벗어나 있어서 누르지 않았어요.", "The page had left the site, so I didn't press it."),
        ("보안문자나 추가 인증이 나와서 누르지 않았어요.", "The site asked for a CAPTCHA or another check, so I didn't press it."),
        ("버튼을 누르려다 실패했어요.", "Pressing the button failed."),
        ("이 사이트는 자동으로 읽는 것을 허용하지 않아요.", "This site doesn't allow automatic reading."),
        ("공고 내용을 복사해 붙여 넣어 주세요.", "Copy the job posting and paste it here."),
        ("이 페이지는 브라우저로 열어야 다 읽을 수 있는데, 이번 달 브라우저 사용 시간을 다 썼어요.", "This page needs a browser to read in full, and this month's browser time is used up."),
        ("다음 달에 다시 열 수 있어요.", "It can be opened again next month."),
        ("지금은 내용을 복사해 붙여 넣어 주세요.", "For now, copy the text and paste it here."),
        ("지금은 Code를 쓸 수 없어요.", "Code isn't available right now."),
        ("지금은 이 서버에서 Code를 실행할 수 없어요.", "Code can't run on this server right now."),
        ("웹에서 지원해 주세요.", "Apply on the website."),
        ("읽기 전용 모드라 실행하지 않았어요.", "Not run, because this is read-only mode."),
        ("서류를 저장했어요", "Document saved"),
        ("자료를 읽었어요", "Material read"),
        ("서류가 준비됐어요", "Your document is ready"),
        ("자료 수집이 끝났어요", "Your material is ready"),
        ("서류", "Document"),
        ("자료", "Material"),
        ("새 서류", "A new document"),
        ("기억 자동 정리를 멈췄어요", "Memory cleanup is off"),
        ("정리 결과를 세 번 연속 읽지 못했어요.", "The cleanup result couldn't be read three times in a row."),
        ("기억은 그대로 두고 자동 정리만 껐어요.", "Your memories stay as they are. Only the automatic cleanup is off."),
        ("시간이 지나서 멈췄어요. 다시 시작해 주세요.", "This timed out. Please start again."),
        ("서류를 근거와 대조해요", "Check the document against the evidence"),
        ("서류를 근거와 대조했어요", "Check the document against the evidence"),
        ("7점 이상인 공고가 2개예요.", "2 job postings score 7 or higher."),
        ("A4 2쪽 · 120KB", "A4, 2 pages · 120KB"),
        ("acme/api · 커밋 목록 (kim)", "acme/api · Commit list (kim)"),
        ("acme/api · 커밋 abc1234", "acme/api · Commit abc1234"),
        ("커밋 3개", "3 commits"),
        ("커밋 내역을 살펴봐요", "Look through the commit history"),
    ]
    assert [(korean, english_text(korean)) for korean, english in lines if english_text(korean) != english] == []
    joined = " ".join([*_SUBMIT_NOTES.values(), ROBOTS_REASON, RENDER_LIMIT_REASON])
    assert HANGUL.search(english_text(joined)) is None
    assert in_lang("서류를 저장했어요", "ko") == "서류를 저장했어요"
    assert text_lang("Built the payments API") == "en"
    assert text_lang("결제 API를 만들었어요") == "ko"
