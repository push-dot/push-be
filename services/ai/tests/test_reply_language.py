from app.harness.personal.prompt import reply_language_note


def test_reply_language_note_uses_the_message_language_then_the_request_locale():
    assert "latest message" in reply_language_note("en")
    assert "use English" in reply_language_note("en")
    assert "use Korean" in reply_language_note("ko")
    assert "use Korean" in reply_language_note(None)
