from app.harness.personal.prompt import reply_language_note
from app.harness.runtime import _state


def test_reply_language_note_uses_the_message_language_then_the_request_locale():
    assert "latest message" in reply_language_note("en")
    assert "use English" in reply_language_note("en")
    assert "use Korean" in reply_language_note("ko")
    assert "use Korean" in reply_language_note(None)


def test_state_carries_the_request_language():
    assert _state({"text": "hi", "lang": "en"}, {})["reply_lang"] == "en"
    assert _state({"text": "hi", "lang": "ko"}, {})["reply_lang"] == "ko"
    assert _state({"text": "hi", "lang": "fr"}, {})["reply_lang"] == "ko"
    assert _state({"text": "hi"}, {})["reply_lang"] == "ko"
