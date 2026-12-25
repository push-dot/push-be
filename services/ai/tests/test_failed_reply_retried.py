"""The reply "could not answer" is tried once more when it cannot be saved."""
from types import SimpleNamespace

from app.domain.services.conversation import store_failed_reply

_ID = "00000000-0000-4000-8000-00000000000{}"
_JOB = {"id": _ID.format(1), "user_id": _ID.format(2), "conversation_id": _ID.format(3),
        "payload": {}}


def _service(failures: int):
    tried, saved = [], []

    async def create_message(message):
        tried.append(message)
        if len(tried) <= failures:
            raise RuntimeError("database away")
        saved.append(message)

    conversations = SimpleNamespace(create_message=create_message)
    return SimpleNamespace(conversations=conversations), tried, saved


async def test_a_reply_that_fails_once_is_saved_the_second_time(caplog):
    svc, tried, saved = _service(1)
    await store_failed_reply(svc, _JOB)
    assert len(tried) == 2 and len(saved) == 1
    assert "failed reply save failed" not in caplog.text


async def test_a_reply_that_fails_twice_is_logged_and_not_tried_again(caplog):
    svc, tried, saved = _service(9)
    await store_failed_reply(svc, _JOB)
    assert len(tried) == 2 and saved == []
    assert caplog.text.count("failed reply save failed") == 1
