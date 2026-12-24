import pytest

from app.harness.personal.prompt import reply_language_note
from app.harness.reply_lang import message_lang


def test_reply_language_note_uses_the_message_language_then_the_request_locale():
    assert "latest message" in reply_language_note("en")
    assert "the user asks for" in reply_language_note("ko")
    assert "use English" in reply_language_note("en")
    assert "use Korean" in reply_language_note("ko")
    assert "use Korean" in reply_language_note(None)


_FILLER = "we build payment screens and more. " * 20
# The same table as services/core-api/test/reply-lang.test.ts.
@pytest.mark.parametrize(
    ("text", "lang"),
    [
        ("Add a task: fix my resume, due tomorrow. Reply in Korean.", "ko"),
        ("할 일 추가해 줘. 영어로 답해 줘.", "en"),
        ("answer in Korean", "ko"),
        ("Respond in Korean", "ko"),
        ("write back in Korean", "ko"),
        ("speak in Korean", "ko"),
        ("talk in Korean", "ko"),
        ("explain in Korean", "ko"),
        ("explain to me in Korean", "ko"),
        ("explain this in Korean", "ko"),
        ("Explain it in Korean", "ko"),
        ("What should I do first? In Korean, please.", "ko"),
        ("What should I do first? Korean please", "ko"),
        ("이번 주에 뭐 해? English, please!", "en"),
        ("한국어로 답해 줘", "ko"),
        ("한글로 설명해 줘", "ko"),
        ("영어로 대답해", "en"),
        ("영어로 말해 줘", "en"),
        ("영어로 말씀해 주세요", "en"),
        ("영어로 알려 줘", "en"),
        ("영어로 얘기해", "en"),
        ("영어로 이야기해 줘", "en"),
        ("영어로 응답해", "en"),
        ("Reply in English. 아니다, 한국어로 답해 줘.", "ko"),
        ("한국어로 답해 줘. Actually, reply in English.", "en"),
        ("영어로 말고 한국어로 답해 줘", "ko"),
        ("영어로 답하지 말고 한국어로 답해 줘", "ko"),
        ("Write my resume in English", "en"),
        ("Write my resume in Korean", "en"),
        ("Write my resume in Korean, please.", "en"),
        ("translate this into Korean", "en"),
        ("translate this into Korean, please", "en"),
        ("영어로 이력서 써 줘", "ko"),
        ("자소서를 영어로 바꿔 줘", "ko"),
        ("I speak Korean", "en"),
        ("영어로 면접을 봐요", "ko"),
        ("영어로 답장 써 줘", "ko"),
        ("영어로 설명서 만들어 줘", "ko"),
        ("영어로 된 공고 알려 줘", "ko"),
        ("don't reply in English", "en"),
        ("Don't reply in Korean.", "en"),
        ("영어로 답하지 마", "ko"),
        ("Reply in Korean. " + _FILLER, "ko"),
        (_FILLER + "Reply in Korean.", "ko"),
        (_FILLER + "Reply in Korean. " + _FILLER, "en"),
    ],
)
def test_a_wish_for_the_reply_language_wins(text, lang):
    assert message_lang(text) == lang
