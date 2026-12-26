"""What the retention pass deletes and what it keeps: each table gets rows on both sides of its period and of its
state, beside rows of another owner. Real Postgres (BILLING_PG_URL); each test runs in a transaction that is rolled
back."""

from __future__ import annotations

import os
import uuid
from datetime import date

import pytest

from app import ratelimit
from app.account_purge import purge_deleted, unhide

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


class Sql(str):
    """A value written into the statement as it is."""


def ago(period: str) -> Sql:
    return Sql(f"now() - interval '{period}'")


def ahead(period: str) -> Sql:
    return Sql(f"now() + interval '{period}'")


@pytest.fixture
async def db():
    conn = await asyncpg.connect(URL)
    tx = conn.transaction()
    await tx.start()
    try:
        yield conn
    finally:
        await tx.rollback()
        await conn.close()


async def put(db, table: str, **values) -> None:
    params: list = []
    slots = []
    for value in values.values():
        if isinstance(value, Sql):
            slots.append(str(value))
        else:
            params.append(value)
            slots.append(f"${len(params)}")
    await db.execute(f"INSERT INTO {table} ({', '.join(values)}) VALUES ({', '.join(slots)})", *params)


async def person(db, **more) -> uuid.UUID:
    uid = uuid.uuid4()
    await put(db, "users", id=uid, provider="test", provider_subject=str(uid), display_name="u", **more)
    return uid


async def company(db, **more) -> uuid.UUID:
    cid = uuid.uuid4()
    await put(db, "companies", id=cid, name="c", **more)
    return cid


async def left(db, table: str, key: str, made: dict) -> set[str]:
    """The labels of the rows of `made` (label -> key) that are still in the table."""
    rows = await db.fetch(f"SELECT {key}::text AS k FROM {table} WHERE {key}::text = ANY($1::text[])",
                          [str(value) for value in made.values()])
    found = {row["k"] for row in rows}
    return {label for label, value in made.items() if str(value) in found}


async def rows(db, table: str, key: str, cases: dict[str, dict]) -> dict:
    made = {}
    for label, values in cases.items():
        values = dict(values)
        made[label] = values.setdefault(key, str(uuid.uuid4()) if key != "id" else uuid.uuid4())
        await put(db, table, **values)
    return made


async def test_tokens_and_codes_go_a_day_after_they_expire(db):
    user = await person(db)
    expiry = {"past": ago("2 days"), "within": ago("23 hours"), "live": ahead("1 day")}
    made = {
        ("oauth_states", "state"): {
            label: {"provider": "google", "code_challenge": "c", "redirect_uri": "r", "expires_at": at}
            for label, at in expiry.items()},
        ("exchange_codes", "code"): {
            label: {"code_challenge": "c", "expires_at": at} for label, at in expiry.items()},
        ("integration_codes", "code"): {
            label: {"user_id": user, "code_challenge": "c", "payload": "{}", "expires_at": at}
            for label, at in expiry.items()},
        ("email_tokens", "id"): {
            label: {"kind": "RESET", "user_id": user, "token_hash": str(uuid.uuid4()), "expires_at": at}
            for label, at in expiry.items()},
        ("contact_email_codes", "id"): {
            label: {"user_id": user, "email": f"{uuid.uuid4()}@e.st", "code_hash": "h", "expires_at": at, "sent_at": at}
            for label, at in expiry.items()},
        ("refresh_tokens", "id"): {
            label: {"user_id": user, "token_hash": str(uuid.uuid4()), "expires_at": at}
            for label, at in expiry.items()},
    }
    keys = {table: await rows(db, table, key, cases) for (table, key), cases in made.items()}
    session = uuid.uuid4()
    await put(db, "refresh_tokens", id=session, user_id=user, token_hash=str(uuid.uuid4()), expires_at=ahead("1 day"))
    keys["access_tokens"] = await rows(db, "access_tokens", "id", {
        label: {"user_id": user, "refresh_token_id": session, "token_hash": str(uuid.uuid4()), "expires_at": at}
        for label, at in expiry.items()})

    await purge_deleted(db, None)

    for (table, key) in [*made, ("access_tokens", "id")]:
        assert await left(db, table, key, keys[table]) == {"within", "live"}, table


async def test_dated_records_go_after_their_own_period(db):
    user, other = await person(db), await person(db)
    keep: dict[str, tuple[str, dict]] = {}

    async def aged(table: str, column: str, gone: str, kept: str, **values) -> None:
        made = await rows(db, table, "id", {
            "gone": {**values, column: ago(gone)}, "kept": {**values, column: ago(kept)}})
        keep[table] = ("id", made)

    await aged("search_queries", "created_at", "31 days", "29 days", term="t")
    await aged("offer_reports", "created_at", "3 years 2 days", "3 years -2 days", reporter_id=user)
    await aged("message_reports", "created_at", "3 years 2 days", "3 years -2 days", user_id=user, reason="other")
    await aged("content_reports", "created_at", "3 years 2 days", "3 years -2 days",
               reporter_id=other, target_type="user", reason="spam")
    keep["phone_codes"] = ("id", await rows(db, "phone_codes", "id", {
        label: {"phone": "+8210", "code_hash": "h", "sent_at": ago(at), "expires_at": ago(at)}
        for label, at in (("gone", "31 days"), ("kept", "29 days"))}))
    keep["idempotency_keys"] = ("id", await rows(db, "idempotency_keys", "id", {
        label: {"user_id": user, "method": "POST", "path": "/p", "key": uuid.uuid4(), "request_hash": "h",
                "created_at": ago(at)}
        for label, at in (("gone", "2 days"), ("kept", "23 hours"))}))

    hashes = {"gone": str(uuid.uuid4()), "kept": str(uuid.uuid4())}
    for label, at in (("gone", "31 days"), ("kept", "29 days")):
        await put(db, "user_memory_tombstones", user_id=user, norm_key=hashes[label], created_at=ago(at))
    keep["user_memory_tombstones"] = ("norm_key", hashes)

    hidden = {"gone": "k-gone", "kept": "k-kept"}
    await put(db, "check_feedback", user_id=user, item_key="k-gone", action="hide", expires_at=ago("1 hour"))
    await put(db, "check_feedback", user_id=user, item_key="k-kept", action="hide", expires_at=ahead("1 hour"))
    keep["check_feedback"] = ("item_key", hidden)

    conversation = uuid.uuid4()
    await put(db, "conversations", id=conversation, user_id=user)
    memories = {}
    for label, at in (("gone", "366 days"), ("kept", "364 days")):
        message, memories[label] = uuid.uuid4(), uuid.uuid4()
        await put(db, "messages", id=message, user_id=user, conversation_id=conversation, role="USER", text="t")
        await put(db, "conversation_memories", id=memories[label], user_id=user, conversation_id=conversation,
                  message_id=message, mode="chat", text="t", embedding="[" + ",".join(["1"] * 1024) + "]",
                  embedding_model="m", created_at=ago(at))
    keep["conversation_memories"] = ("id", memories)

    post = uuid.uuid4()
    await put(db, "posts", id=post, user_id=user, category="talk", title="t", body="b")
    today = await db.fetchval("SELECT (now() AT TIME ZONE 'Asia/Seoul')::date")
    viewers = {}
    for label, days in (("gone", 3), ("kept", 2)):
        viewers[label] = await person(db)
        await put(db, "post_views", user_id=viewers[label], post_id=post,
                  viewed_on=date.fromordinal(today.toordinal() - days))
    keep["post_views"] = ("user_id", viewers)

    await purge_deleted(db, None)

    for table, (key, made) in keep.items():
        assert await left(db, table, key, made) == {"kept"}, table


async def test_deleted_materials_and_finished_work_keep_what_is_live_or_recent(db):
    user, friend = await person(db), await person(db)
    old, recent = ago("31 days"), ago("29 days")
    documents = await rows(db, "documents", "id", {
        label: {"user_id": user, "title": "t", "kind": "RESUME", "template": "t", "status": status, "updated_at": at}
        for label, status, at in (("gone", "ARCHIVED", old), ("recent", "ARCHIVED", recent), ("live", "DRAFT", old))})
    evidence = await rows(db, "career_evidence", "id", {
        label: {"user_id": user, "kind": "k", "title": "t", "source_text": "s", "archived": archived, "updated_at": at}
        for label, archived, at in (("gone", True, old), ("recent", True, recent), ("live", False, old))})
    operations = await rows(db, "operations", "id", {
        label: {"user_id": friend, "type": "t", "status": status, "updated_at": at, "result": "{}"}
        for label, status, at in (("gone", "SUCCEEDED", old), ("recent", "SUCCEEDED", recent),
                                  ("waiting", "NEEDS_INPUT", old), ("queued", "QUEUED", old))})
    plan = uuid.uuid4()
    await put(db, "project_blueprints", id=plan, user_id=user, title="p")
    runs = await rows(db, "cli_runs", "id", {
        label: {"user_id": user, "project_id": plan, "provider": "PUSH", "runner": "GITHUB_ACTIONS", "state": "VERIFIED",
                "prompt": "secret", "payload_hash": "h", "finished_at": at}
        for label, at in (("gone", old), ("recent", recent))})
    bot = uuid.uuid4()
    await put(db, "bots", id=bot, user_id=user, kind="push", display_name="b")
    wakeups = await rows(db, "bot_wakeups", "id", {
        label: {"user_id": user, "bot_id": bot, "source": "proposed", "status": status, "dedupe_key": str(uuid.uuid4()),
                "slot_key": label, "scheduled_for": at, "updated_at": at}
        for label, status, at in (("gone", "DONE", old), ("recent", "DONE", recent), ("waiting", "QUEUED", old))})

    await purge_deleted(db, None)

    assert await left(db, "documents", "id", documents) == {"recent", "live"}
    assert await left(db, "career_evidence", "id", evidence) == {"recent", "live"}
    filled = {r["id"] for r in await db.fetch("SELECT id FROM operations WHERE user_id = $1 AND result IS NOT NULL", friend)}
    assert filled == {operations[label] for label in ("recent", "waiting", "queued")}
    prompts = {r["id"] for r in await db.fetch("SELECT id FROM cli_runs WHERE user_id = $1 AND prompt <> ''", user)}
    assert prompts == {runs["recent"]}
    assert await left(db, "bot_wakeups", "id", wakeups) == {"recent", "waiting"}


async def test_only_records_nobody_owns_age_out_and_only_orphan_keys(db):
    user, gone_user = await person(db), uuid.uuid4()
    firm = await company(db)
    old, recent = ago("5 years 2 days"), ago("5 years -2 days")
    iap = await rows(db, "iap_subscriptions", "id", {
        label: {"user_id": owner, "platform": "APP_STORE", "original_transaction_id": str(uuid.uuid4()),
                "product_id": "p", "status": "CANCELED", "detached_at": at}
        for label, owner, at in (("gone", None, old), ("recent", None, recent), ("owned", user, old))})
    toss = await rows(db, "toss_orders", "order_id", {
        label: {"company_id": owner, "kind": "TOPUP", "amount": 1, "detached_at": at}
        for label, owner, at in (("gone", None, old), ("recent", None, recent), ("owned", firm, old))})
    ledger = await rows(db, "billing_ledger", "id", {
        label: {"user_id": owner, "company_id": of, "type": "PURCHASE", "amount_micro_credits": 1, "balance_after": 1,
                "reference_id": str(uuid.uuid4()), "created_at": at}
        for label, owner, of, at in (("gone", None, None, old), ("recent", None, None, recent),
                                     ("user", user, None, old), ("company", None, firm, old))})
    keys = {
        "gone": f"deadline:{gone_user}:a", "owned": f"deadline:{user}:a", "later": f"watch:new:{gone_user}:b",
    }
    for label, key in keys.items():
        await put(db, "notification_dedupes", dedupe_key=key,
                  created_at=ahead("1 hour") if label == "later" else ago("1 hour"))
    signups, tokens = {}, {"live": ahead("1 hour"), "expired": ago("2 hours"), "none": None}
    for label, at in {**tokens, "young": None}.items():
        signups[label] = uuid.uuid4()
        await put(db, "email_signups", id=signups[label], email=f"{label}-{uuid.uuid4()}@e.st", is_employer=False,
                  display_name="n", created_at=ago("23 hours" if label == "young" else "2 days"))
        if at is not None:
            await put(db, "email_tokens", id=uuid.uuid4(), kind="VERIFY", signup_id=signups[label],
                      token_hash=str(uuid.uuid4()), expires_at=at)
    invites = await rows(db, "company_invites", "id", {
        label: {"company_id": firm, "email": f"{label}@e.st", "token_hash": str(uuid.uuid4()), "expires_at": at,
                "accepted_at": accepted}
        for label, at, accepted in (("gone", ago("2 days"), None), ("recent", ago("23 hours"), None),
                                    ("accepted", ago("2 days"), ago("3 days")))})

    await purge_deleted(db, None)

    assert await left(db, "iap_subscriptions", "id", iap) == {"recent", "owned"}
    assert await left(db, "toss_orders", "order_id", toss) == {"recent", "owned"}
    assert await left(db, "billing_ledger", "id", ledger) == {"recent", "user", "company"}
    assert await left(db, "notification_dedupes", "dedupe_key", keys) == {"owned", "later"}
    assert await left(db, "email_signups", "id", signups) == {"live", "young"}
    assert await left(db, "company_invites", "id", invites) == {"recent", "accepted"}


async def test_a_purged_account_takes_its_own_files_and_tokens_only(db, tmp_path):
    images = tmp_path / "images"
    images.mkdir()
    people = {}
    for label, at in (("gone", ago("31 days")), ("stays", ago("29 days")), ("live", Sql("NULL"))):
        user = people[label] = await person(db, deletion_requested_at=at)
        await put(db, "apple_sign_in_tokens", user_id=user, token_ciphertext=b"c", token_nonce=b"n")
        await put(db, "posts", id=uuid.uuid4(), user_id=user, category="talk", title="t", body="b",
                  image_keys=f'["post-{label}"]')
        await put(db, "profiles", user_id=user, avatar_key=f"avatar-{label}")
        for name in (f"post-{label}", f"avatar-{label}"):
            (images / name).write_bytes(b"x")

    await purge_deleted(db, str(tmp_path))

    assert await left(db, "users", "id", people) == {"stays", "live"}
    revoked = {r["user_id"] for r in await db.fetch(
        "SELECT user_id FROM oauth_revocations WHERE user_id = ANY($1::uuid[])", list(people.values()))}
    assert revoked == {people["gone"]}
    assert sorted(path.name for path in images.iterdir()) == ["avatar-live", "avatar-stays", "post-live", "post-stays"]


async def test_a_purged_company_takes_its_own_scores_and_logo_only(db):
    firms, scores, logos = {}, {}, {}
    for label, at in (("gone", ago("31 days")), ("stays", ago("29 days"))):
        logos[label] = str(uuid.uuid4())
        await put(db, "upload_images", key=logos[label], mime_type="image/png")
        firms[label] = await company(db, deletion_requested_at=at, logo_key=logos[label])
        posting = uuid.uuid4()
        await put(db, "job_postings", id=posting, company_id=firms[label], company="c", title="t", job_category="dev",
                  career_min=0, location="l", employment_type="full_time", description="d")
        user = await person(db)
        document = uuid.uuid4()
        await put(db, "documents", id=document, user_id=user, title="t", kind="RESUME", template="t")
        scores[label] = posting
        await put(db, "posting_fit_cache", user_id=user, posting_id=posting, document_id=document, fit_score=1,
                  parts="{}")

    await purge_deleted(db, None)

    assert await left(db, "companies", "id", firms) == {"stays"}
    assert await left(db, "posting_fit_cache", "posting_id", scores) == {"stays"}
    assert await left(db, "upload_images", "key", logos) == {"stays"}


async def test_a_hiding_ends_on_its_date_and_tells_its_own_author_only(db):
    author, other = await person(db), await person(db)
    for user, token in ((author, "author-phone"), (other, "other-phone")):
        await put(db, "user_devices", user_id=user, token=token, platform="ios", app="push")
    posts = await rows(db, "posts", "id", {
        label: {"user_id": author, "category": "talk", "title": "t", "body": "b", "hidden_at": ago("2 days"),
                "hidden_until": at}
        for label, at in (("ended", ago("1 hour")), ("running", ahead("1 hour")))})
    comments = await rows(db, "post_comments", "id", {
        label: {"post_id": posts["ended"], "user_id": author, "body": "b", "hidden_at": ago("2 days"), "hidden_until": at}
        for label, at in (("ended", ago("1 hour")), ("running", ahead("1 hour")))})
    sent: list[str] = []

    async def push(messages, _counts):
        sent.extend(m["to"] for m in messages)
        return True

    await unhide(db, push)

    for table, made in (("posts", posts), ("post_comments", comments)):
        hidden = {r["id"] for r in await db.fetch(f"SELECT id FROM {table} WHERE user_id = $1 AND hidden_at IS NOT NULL", author)}
        assert hidden == {made["running"]}, table
    assert "author-phone" in sent and "other-phone" not in sent


async def test_the_limit_sweep_keeps_live_buckets(db):
    buckets = await rows(db, "rate_limits", "bucket", {
        "gone": {"hits": 1, "expires_at": ago("1 minute")}, "live": {"hits": 1, "expires_at": ahead("1 minute")}})

    await ratelimit.sweep(db)

    assert await left(db, "rate_limits", "bucket", buckets) == {"live"}
