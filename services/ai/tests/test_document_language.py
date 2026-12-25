import pytest

from app.harness.reply_lang import english_note, named_document_language, phase_note, turn_lang


@pytest.mark.parametrize(
    ("text", "named"),
    [
        ("Write my resume in Korean", "Korean"),
        ("Make me an English cover letter", "English"),
        ("Can you translate this in English?", "English"),
        ("영어로 이력서 써줘", "English"),
        ("이력서를 영문으로 만들어줘", "English"),
        ("국문 자기소개서 만들어줘", "Korean"),
        ("Rewrite my resume for this job", None),
        ("영어로 답해줘", None),
        ("Requirements: fluent in English", None),
        ("Write clear documents in English. " + "Own the frontend platform. " * 20, None),
    ],
)
def test_named_document_language(text, named):
    assert named_document_language(text) == named


def test_the_english_note_names_app_screens():
    note = english_note()
    assert "the screen list gives" in note
    assert "My › Settings" not in note  # noqa: RUF001 - the menu path as the app writes it


def test_the_named_language_wins_in_both_chat_languages():
    token = turn_lang.set("ko")
    try:
        assert phase_note({}) == ""
        assert "Document language: English" in phase_note({"document_language": "English"})
        turn_lang.set("en")
        assert "Document language: Korean" in phase_note({"document_language": "Korean"})
    finally:
        turn_lang.reset(token)
