"""The stored approval title follows the turn language. The card event stays as it was written."""

from uuid import UUID

from app.harness.approvals import insert_chat_approval
from app.harness.reply_lang import turn_lang

EVENT_ID = "22222222-2222-4222-8222-222222222222"


class _Db:
    def __init__(self):
        self.calls = []

    def q(self):
        return self

    async def execute(self, sql, *args):
        self.calls.append((sql, args))


def _event():
    return {"id": EVENT_ID, "kind": "DOCUMENT_EDIT", "title": "끝내지 못했어요", "options": [{"id": "ok", "label": "확인"}]}


async def test_an_english_turn_stores_the_english_title_and_leaves_the_event():
    event = _event()
    db = _Db()
    token = turn_lang.set("en")
    try:
        await insert_chat_approval(db, None, None, event, None)
    finally:
        turn_lang.reset(token)
    assert db.calls[0][1][6] == "Couldn't finish"
    assert event["title"] == "끝내지 못했어요"


async def test_a_korean_turn_stores_the_title_as_written():
    event = _event()
    db = _Db()
    token = turn_lang.set("ko")
    try:
        await insert_chat_approval(db, None, None, event, None)
    finally:
        turn_lang.reset(token)
    assert db.calls[0][1][6] == "끝내지 못했어요"
    assert event["title"] == "끝내지 못했어요"
    assert isinstance(db.calls[0][1][0], UUID)
