"""Whose approval card, link, token and saved answer a request may use: two people or companies hold rows of the same
kind. Real Postgres (BILLING_PG_URL)."""

from __future__ import annotations

import os
from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app import ratelimit
from app.db import NotFoundError
from app.harness.approval import approval_conversation_id, card_unsent, site_granted, user_supplied
from app.harness.personal.site_submit import _approved_submit, _card_file_name
from app.infrastructure.store_auth import IdempotencyStore, SessionStore
from push_agent.harness.tools import _stage_rows

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    conn = await asyncpg.connect(URL)
    await _init_conn(conn)
    tx = conn.transaction()
    await tx.start()
    try:
        yield DB(conn)
    finally:
        await tx.rollback()
        await conn.close()


async def put(db, table, **values):
    slots = ", ".join(f"${n}" for n in range(1, len(values) + 1))
    await db.q().execute(f"INSERT INTO {table} ({', '.join(values)}) VALUES ({slots})", *values.values())


async def person(db):
    user = uuid4()
    await put(db, "users", id=user, provider="test", provider_subject=str(user), display_name=f"u-{user}")
    return user


async def conversation(db, user, **more):
    cid = uuid4()
    await put(db, "conversations", id=cid, user_id=user, **more)
    return cid


async def test_a_site_form_is_sent_only_on_this_persons_approved_card_for_it(db):
    mine, theirs = await person(db), await person(db)
    shown = {"snapshot_id": "s", "form_hash": "h", "label": "보내기"}

    async def allowed(*, owner=mine, status="APPROVED", tool="submit_form", **changed):
        card = uuid4()
        await put(db, "approvals", id=card, user_id=owner, kind="TOOL_ACTION", target_id=card, payload_hash="h",
                  status=status, tool_name=tool, tool_args={**shown, **changed})
        return await _approved_submit(SimpleNamespace(db=db, user_id=mine), SimpleNamespace(**shown), str(card))

    assert await allowed() is True
    assert await allowed(owner=theirs) is False
    assert await allowed(status="PENDING") is False
    assert await allowed(tool="open_page") is False
    for field in shown:
        assert await allowed(**{field: "other"}) is False, field


async def test_a_card_names_only_its_own_persons_file(db):
    mine, theirs = await person(db), await person(db)
    files = {}
    for owner in (mine, theirs):
        files[owner] = uuid4()
        await put(db, "sources", id=files[owner], user_id=owner, file_name=f"{owner}.pdf",
                  mime_type="application/pdf", size=1, sha256="x", path=str(owner))
    token = approval_conversation_id.set(str(await conversation(db, mine)))
    try:
        assert await _card_file_name(db, str(files[mine])) == f"{mine}.pdf"
        assert await _card_file_name(db, str(files[theirs])) is None
    finally:
        approval_conversation_id.reset(token)


async def test_only_this_persons_own_live_address_counts_as_given(db):
    mine, theirs = await person(db), await person(db)
    talk = await conversation(db, mine)

    async def link(owner, url, **more):
        lid = uuid4()
        await put(db, "user_links", id=lid, user_id=owner, kind="other", url=url, **more)
        return lid

    async def said(author, text, role="USER", attachments=()):
        await put(db, "messages", id=uuid4(), user_id=author, conversation_id=talk, role=role, text=text,
                  attachments=list(attachments))

    async def given(url):
        return await user_supplied(db, talk, mine, url)

    await said(theirs, "https://a.example.com/theirs")
    await said(mine, "https://a.example.com/answered", role="ASSISTANT")
    attached = await link(theirs, "https://b.example.com/attached")
    await said(mine, "이거", attachments=[{"kind": "link", "id": str(attached)}])
    await link(theirs, "https://c.example.com/saved")
    await link(mine, "https://c.example.com/removed",
               deleted_at=await db.q().fetchval("SELECT now()"))
    await link(mine, "https://c.example.com/kept")

    assert await given("https://c.example.com/kept")
    for url in ("https://a.example.com/theirs", "https://a.example.com/answered", "https://b.example.com/attached",
                "https://c.example.com/saved", "https://c.example.com/removed"):
        assert not await given(url), url


async def test_a_site_grant_is_the_conversations_bots_for_that_host(db):
    mine = await person(db)
    bots = []
    for _ in range(2):
        bots.append(uuid4())
        await put(db, "bots", id=bots[-1], user_id=mine, kind="company", display_name="b", company_name=str(bots[-1]))
    await put(db, "bot_site_grants", bot_id=bots[0], host="a.example.com", kind="other")
    await put(db, "bot_site_grants", bot_id=bots[1], host="b.example.com", kind="other")
    talk = await conversation(db, mine, bot_id=bots[0])

    await conversation(db, mine, bot_id=bots[1])

    assert await site_granted(db, talk, "https://a.example.com/x")
    assert not await site_granted(db, talk, "https://b.example.com/x")


async def test_only_a_pending_card_is_shown_again(db):
    mine = await person(db)
    cards = {}
    for status in ("PENDING", "APPROVED"):
        cards[status] = uuid4()
        await put(db, "approvals", id=cards[status], user_id=mine, kind="TOOL_ACTION", target_id=cards[status],
                  payload_hash="h", status=status)

    assert await card_unsent(db, str(cards["PENDING"]))
    assert not await card_unsent(db, str(cards["APPROVED"]))


async def test_a_token_is_first_used_once_and_only_while_it_lives(db):
    mine = await person(db)
    now = await db.q().fetchval("SELECT now()")
    session = uuid4()
    await put(db, "refresh_tokens", id=session, user_id=mine, token_hash=str(session), expires_at=now)
    for name, expires in (("live", now + timedelta(hours=1)), ("ended", now - timedelta(hours=1))):
        await put(db, "access_tokens", id=uuid4(), user_id=mine, refresh_token_id=session,
                  token_hash=f"{name}-{mine}", expires_at=expires)
    store = SessionStore(db)

    assert await store.mark_first_use(f"live-{mine}")
    assert not await store.mark_first_use(f"live-{mine}")
    assert not await store.mark_first_use(f"ended-{mine}")


async def test_a_saved_answer_belongs_to_its_person_and_stays_once_given(db):
    mine, theirs = await person(db), await person(db)
    key, row = uuid4(), uuid4()
    await put(db, "idempotency_keys", id=row, user_id=theirs, method="POST", path="/p", key=key, request_hash="h",
              response_status=200)
    store = IdempotencyStore(db)

    with pytest.raises(NotFoundError):
        await store.get(mine, "POST", "/p", key)
    await store.delete_pending(row)
    assert (await store.get(theirs, "POST", "/p", key)).id == row


async def test_a_full_limit_is_not_counted_further(db):
    ratelimit._known_hits.clear()
    key, answers = str(uuid4()), []
    for _ in range(3):
        answers.append(await ratelimit.allow(db.q(), "t", key, 2, now=1_000_000.0))
        ratelimit._known_hits.clear()

    assert answers == [True, True, False]
    assert await db.q().fetchval("SELECT max(hits) FROM rate_limits WHERE bucket LIKE '%' || $1 || '%'", key) == 2


async def test_a_stage_card_shows_only_this_companys_applicant(db):
    firms, sent = [], []
    for _ in range(2):
        firm, user, job, application, posting = uuid4(), await person(db), uuid4(), uuid4(), uuid4()
        firms.append(firm)
        await put(db, "companies", id=firm, name="c")
        await put(db, "job_postings", id=posting, company_id=firm, company="c", title="t", job_category="dev",
                  career_min=0, location="l", employment_type="full_time", description="d")
        await put(db, "jobs", id=job, user_id=user, company="c", title="t", source_kind="posting", source_text="t",
                  source_posting_id=posting)
        await put(db, "applications", id=application, user_id=user, job_id=job, company="c", title="t")
        await put(db, "application_events", id=uuid4(), user_id=user, application_id=application, type="APPLIED")
        sent.append({"application_id": application, "posting_id": posting, "stage": "INTERVIEW"})
    employer = await person(db)
    token = approval_conversation_id.set(str(await conversation(db, employer, company_id=firms[0])))
    try:
        assert len(await _stage_rows(sent[0], db)) == 1
        assert await _stage_rows(sent[1], db) == []
    finally:
        approval_conversation_id.reset(token)
