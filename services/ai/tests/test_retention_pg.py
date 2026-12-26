"""The retention purge on a migrated Postgres (CI job test-db sets RETENTION_PG_URL).

Each test runs inside a transaction that is rolled back.
"""

import asyncio
import json
import os
import uuid
from datetime import UTC

import pytest

from app import account_purge
from app.account_purge import CONTENT_REPORTS_SQL, MESSAGE_REPORTS_SQL, RETENTION, purge_deleted
from app.infrastructure.images import image_dir
from app.queue.admin import AdminJobs

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("RETENTION_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="RETENTION_PG_URL is not set")

# Every foreign key in the schema, as (child table, child column, parent table,
# parent column, delete action). Single-column keys only; the schema has no other kind.
FKS_SQL = (
    "SELECT c.conrelid::regclass::text AS child, a.attname AS col, "
    "c.confrelid::regclass::text AS parent, pa.attname AS pcol, c.confdeltype::text AS action "
    "FROM pg_constraint c "
    "JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1] "
    "JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = c.confkey[1] "
    "WHERE c.contype = 'f'"
)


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


async def owned_rows(conn, company_id) -> dict[str, list[str]]:
    """Rows reachable from the company through ON DELETE CASCADE keys, as JSON text per table."""
    fks = [fk for fk in await conn.fetch(FKS_SQL) if fk["action"] == "c"]
    rows = {
        "companies": [
            r["j"]
            for r in await conn.fetch(
                "SELECT to_jsonb(t)::text AS j FROM companies t WHERE id = $1", company_id
            )
        ]
    }
    changed = True
    while changed:
        changed = False
        for fk in fks:
            if fk["parent"] not in rows:
                continue
            keys = [str(json.loads(r)[fk["pcol"]]) for r in rows[fk["parent"]]]
            found = await conn.fetch(
                f"SELECT to_jsonb(t)::text AS j FROM {fk['child']} t "
                f"WHERE {fk['col']}::text = ANY($1::text[])",
                keys,
            )
            seen = rows.setdefault(fk["child"], [])
            new = [r["j"] for r in found if r["j"] not in seen]
            if new:
                seen += new
                changed = True
    return {table: sorted(found) for table, found in rows.items() if found}


async def seed_company(conn, days_ago: int) -> dict:
    ids = {
        k: uuid.uuid4()
        for k in ("admin", "candidate", "company", "posting", "conversation", "document")
    }
    logo = f"logo-{ids['company']}.png"
    await conn.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES "
        "($1, 'test', md5(random()::text), 'admin'), "
        "($2, 'test', md5(random()::text), 'candidate')",
        ids["admin"],
        ids["candidate"],
    )
    await conn.execute(
        "INSERT INTO companies (id, name, logo_key, deletion_requested_at) "
        "VALUES ($1, 'co', $2, now() - make_interval(days => $3))",
        ids["company"],
        logo,
        days_ago,
    )
    await conn.execute(
        "INSERT INTO upload_images (key, user_id, mime_type, object_key, size) "
        "VALUES ($1, $2, 'image/png', $3, 1)",
        logo,
        ids["admin"],
        f"images/{logo}",
    )
    await conn.execute(
        "INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'ADMIN')",
        ids["company"],
        ids["admin"],
    )
    await conn.execute(
        "INSERT INTO company_invites (id, company_id, email, token_hash, expires_at) "
        "VALUES ($1, $2, 'a@b.c', md5(random()::text), now() + interval '1 day')",
        uuid.uuid4(),
        ids["company"],
    )
    await conn.execute(
        "INSERT INTO job_postings (id, company_id, company, title, job_category, career_min, "
        "location, employment_type, description) "
        "VALUES ($1, $2, 'co', 'dev', 'dev', 0, 'Seoul', 'full_time', 'd')",
        ids["posting"],
        ids["company"],
    )
    await conn.execute(
        "INSERT INTO posting_views (user_id, posting_id, viewed_on) VALUES ($1, $2, current_date)",
        ids["candidate"],
        ids["posting"],
    )
    await conn.execute(
        "INSERT INTO bookmarks (user_id, posting_id) VALUES ($1, $2)",
        ids["candidate"],
        ids["posting"],
    )
    await conn.execute(
        "INSERT INTO documents (id, user_id, title, kind, template, status) "
        "VALUES ($1, $2, 't', 'RESUME', 'SIMPLE', 'DRAFT')",
        ids["document"],
        ids["candidate"],
    )
    await conn.execute(
        "INSERT INTO posting_fit_cache (user_id, posting_id, document_id, fit_score, parts) "
        "VALUES ($1, $2, $3, 1, '{}')",
        ids["candidate"],
        ids["posting"],
        ids["document"],
    )
    await conn.execute(
        "INSERT INTO jobs (id, user_id, company, title, source_kind, source_text, "
        "source_posting_id) "
        "VALUES ($1, $2, 'co', 'dev', 'posting', 't', $3)",
        uuid.uuid4(),
        ids["candidate"],
        ids["posting"],
    )
    await conn.execute(
        "INSERT INTO conversations (id, user_id, company_id, posting_id) VALUES ($1, $2, $3, $4)",
        ids["conversation"],
        ids["admin"],
        ids["company"],
        ids["posting"],
    )
    await conn.execute(
        "INSERT INTO messages (id, user_id, conversation_id, role, text) "
        "VALUES ($1, $2, $3, 'USER', 'hi')",
        uuid.uuid4(),
        ids["admin"],
        ids["conversation"],
    )
    await conn.execute(
        "INSERT INTO conversation_attachments (id, conversation_id, company_id, file_name, "
        "mime_type, object_key) VALUES ($1, $2, $3, 'a.pdf', 'application/pdf', 'attachments/x')",
        uuid.uuid4(),
        ids["conversation"],
        ids["company"],
    )
    await conn.execute(
        "INSERT INTO conversation_shares (conversation_id, token_hash) "
        "VALUES ($1, md5(random()::text))",
        ids["conversation"],
    )
    await conn.execute(
        "INSERT INTO workspace_files (conversation_id, name, body) VALUES ($1, 'notes.md', 'x')",
        ids["conversation"],
    )
    review = uuid.uuid4()
    await conn.execute(
        "INSERT INTO employer_reviews (id, company_id, conversation_id, attachment_name, report) "
        "VALUES ($1, $2, $3, 'a.pdf', '{}')",
        review,
        ids["company"],
        ids["conversation"],
    )
    await conn.execute(
        "INSERT INTO employer_interview_kits (id, company_id, conversation_id, kit, review_id) "
        "VALUES ($1, $2, $3, '{}', $4)",
        uuid.uuid4(),
        ids["company"],
        ids["conversation"],
        review,
    )
    await conn.execute(
        "INSERT INTO rag_nodes (id, company_id, source_type, source_id, seq, text, embedding, "
        "embedding_model) VALUES ($1, $2, 'posting', $3, 0, 't', "
        "array_fill(0::real, ARRAY[1024])::vector, 'm')",
        uuid.uuid4(),
        ids["company"],
        ids["posting"],
    )
    ids["ledger"] = uuid.uuid4()
    await conn.execute(
        "INSERT INTO billing_ledger (id, company_id, type, amount_micro_credits, balance_after) "
        "VALUES ($1, $2, 'TOPUP', 1, 1)",
        ids["ledger"],
        ids["company"],
    )
    ids["logo"] = logo
    return ids


async def test_company_rows_are_gone_30_days_after_deletion(db):
    gone = await seed_company(db, days_ago=31)
    kept = await seed_company(db, days_ago=29)
    before = await owned_rows(db, gone["company"])
    kept_before = await owned_rows(db, kept["company"])
    # The seed reaches every table a company owns through a cascading key.
    assert {
        "company_members",
        "company_invites",
        "job_postings",
        "posting_views",
        "bookmarks",
        "conversations",
        "messages",
        "conversation_attachments",
        "conversation_shares",
        "employer_reviews",
        "employer_interview_kits",
        "rag_nodes",
    } <= set(before)

    await purge_deleted(db, None)

    for table, rows in before.items():
        left = await db.fetchval(
            f"SELECT count(*) FROM {table} t WHERE to_jsonb(t)::text = ANY($1::text[])", rows
        )
        assert left == 0, table
    # No key anywhere still points at the company.
    for fk in await db.fetch(FKS_SQL):
        if fk["parent"] == "companies":
            assert (
                await db.fetchval(
                    f"SELECT count(*) FROM {fk['child']} WHERE {fk['col']} = $1", gone["company"]
                )
                == 0
            )
    # Rows without a foreign key.
    assert (
        await db.fetchval(
            "SELECT count(*) FROM workspace_files WHERE conversation_id = $1", gone["conversation"]
        )
        == 0
    )
    assert (
        await db.fetchval(
            "SELECT count(*) FROM posting_fit_cache WHERE posting_id = $1", gone["posting"]
        )
        == 0
    )
    assert await db.fetchval("SELECT count(*) FROM upload_images WHERE key = $1", gone["logo"]) == 0
    # Kept: payment record without the company, the candidate's own job, the younger company.
    assert (
        await db.fetchval(
            "SELECT company_id IS NULL FROM billing_ledger WHERE id = $1", gone["ledger"]
        )
        is True
    )
    assert (
        await db.fetchval(
            "SELECT count(*) FROM jobs WHERE user_id = $1 AND source_posting_id IS NULL",
            gone["candidate"],
        )
        == 1
    )
    assert await owned_rows(db, kept["company"]) == kept_before
    assert (
        await db.fetchval(
            "SELECT count(*) FROM workspace_files WHERE conversation_id = $1", kept["conversation"]
        )
        == 1
    )

    # Idempotent: a second run changes nothing.
    await purge_deleted(db, None)
    assert await owned_rows(db, kept["company"]) == kept_before


async def test_sweeps_delete_only_rows_past_their_period(db):
    user = uuid.uuid4()
    await db.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'test', md5(random()::text), 'u')",
        user,
    )

    async def ages(sql, *args):
        await db.execute(sql, *args)

    old, new = "now() - interval '31 days'", "now() - interval '29 days'"
    for at in (old, new):
        await ages(
            f"INSERT INTO phone_codes (id, phone, code_hash, expires_at, sent_at) "
            f"VALUES ($1, '010', 'h', {at}, {at})",
            uuid.uuid4(),
        )
        await ages(
            f"INSERT INTO search_queries (id, term, created_at) VALUES ($1, 't', {at})",
            uuid.uuid4(),
        )
        await ages(
            f"INSERT INTO user_memory_tombstones (user_id, norm_key, created_at) VALUES ($1, 'h', {at})", user
        )
    for key, at in (("a", "now() - interval '1 minute'"), ("b", "now() + interval '1 day'")):
        await ages(
            f"INSERT INTO check_feedback (user_id, item_key, action, expires_at) VALUES ($1, $2, 'hide', {at})",
            user,
            key,
        )
    for at in ("now() - interval '25 hours'", "now() - interval '23 hours'"):
        refresh = uuid.uuid4()
        await ages(
            f"INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) "
            f"VALUES ($1, $2, md5(random()::text), {at})",
            refresh,
            user,
        )
        await ages(
            "INSERT INTO access_tokens (id, user_id, token_hash, refresh_token_id, "
            "expires_at) VALUES ($1, $2, md5(random()::text), $3, now() + interval '1 hour')",
            uuid.uuid4(),
            user,
            refresh,
        )
        await ages(
            f"INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, "
            f"expires_at) VALUES ($1, 'g', 'c', 'r', {at})",
            str(uuid.uuid4()),
        )
        await ages(
            f"INSERT INTO contact_email_codes (id, user_id, email, code_hash, expires_at, "
            f"sent_at, purpose) VALUES ($1, NULL, 'a@push.app', 'h', {at}, {at}, 'SIGNUP')",
            uuid.uuid4(),
        )
        await ages(
            f"INSERT INTO contact_email_codes (id, user_id, email, code_hash, expires_at, "
            f"sent_at, purpose) VALUES ($1, $2, 'a@push.app', 'h', {at}, {at}, 'CONTACT')",
            uuid.uuid4(),
            user,
        )
        await ages(
            f"INSERT INTO idempotency_keys (id, user_id, method, path, key, request_hash, "
            f"created_at) VALUES ($1, $2, 'POST', '/x', $1, 'h', {at})",
            uuid.uuid4(),
            user,
        )
    # Unverified signups: old with no token (gone), old with a live resent token (kept), new (kept).
    signups = [uuid.uuid4() for _ in range(3)]
    for signup, at in zip(
        signups, ("now() - interval '2 days'", "now() - interval '2 days'", "now()"), strict=True
    ):
        await ages(
            f"INSERT INTO email_signups (id, email, password_hash, is_employer, "
            f"display_name, created_at) VALUES ($1, md5(random()::text), 'h', false, 'n', {at})",
            signup,
        )
    await ages(
        "INSERT INTO email_tokens (id, signup_id, kind, token_hash, expires_at) "
        "VALUES ($1, $2, 'VERIFY', md5(random()::text), now() + interval '1 hour')",
        uuid.uuid4(),
        signups[1],
    )
    # Payments: purged owner and 5+ years old (gone), purged owner and younger (kept),
    # live owner and 5+ years old (kept: balances read it).
    for owner, at in (
        (None, "now() - interval '5 years 1 day'"),
        (None, "now() - interval '4 years'"),
        (user, "now() - interval '5 years 1 day'"),
    ):
        await ages(
            f"INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, "
            f"balance_after, created_at) VALUES ($1, $2, 'TOPUP', 1, 1, {at})",
            uuid.uuid4(),
            owner,
        )
    for at in ("now() - interval '3 years 1 day'", "now() - interval '2 years'"):
        await ages(
            f"INSERT INTO offer_reports (id, reporter_id, created_at) VALUES ($1, $2, {at})",
            uuid.uuid4(),
            user,
        )

    async def counts():
        return {
            t: await db.fetchval(f"SELECT count(*) FROM {t}")
            for t in (
                "phone_codes",
                "search_queries",
                "user_memory_tombstones",
                "check_feedback",
                "refresh_tokens",
                "access_tokens",
                "oauth_states",
                "idempotency_keys",
                "contact_email_codes",
                "email_signups",
                "billing_ledger",
                "offer_reports",
            )
        }

    start = await counts()
    await purge_deleted(db, None)
    after = await counts()
    assert {t: start[t] - after[t] for t in start} == {
        "phone_codes": 1,
        "search_queries": 1,
        "user_memory_tombstones": 1,
        "check_feedback": 1,
        "refresh_tokens": 1,
        "access_tokens": 1,
        "oauth_states": 1,
        "idempotency_keys": 1,
        "contact_email_codes": 2,
        "email_signups": 1,
        "billing_ledger": 1,
        "offer_reports": 1,
    }
    assert (
        await db.fetchval(
            "SELECT count(*) FROM email_signups WHERE id = ANY($1::uuid[])", signups[1:]
        )
        == 2
    )

    await purge_deleted(db, None)
    assert await counts() == after


async def test_only_unaccepted_invites_are_deleted_once_expired(db):
    company = uuid.uuid4()
    await db.execute("INSERT INTO companies (id, name) VALUES ($1, 'co')", company)
    invites = {}
    for name, expires, accepted in (
        ("expired", "now() - interval '25 hours'", "NULL"),
        ("accepted", "now() - interval '25 hours'", "now() - interval '2 days'"),
        ("recent", "now() - interval '23 hours'", "NULL"),
    ):
        invites[name] = uuid.uuid4()
        await db.execute(
            f"INSERT INTO company_invites (id, company_id, email, token_hash, expires_at, "
            f"accepted_at) VALUES ($1, $2, 'a@b.c', md5(random()::text), {expires}, {accepted})",
            invites[name],
            company,
        )

    await purge_deleted(db, None)

    left = {
        r["id"]
        for r in await db.fetch("SELECT id FROM company_invites WHERE company_id = $1", company)
    }
    assert left == {invites["accepted"], invites["recent"]}


async def test_a_sweep_deletes_in_batches_and_leaves_the_rest_for_the_next_pass(db, monkeypatch):
    monkeypatch.setattr(account_purge, "SWEEP_BATCH", 2)
    monkeypatch.setattr(account_purge, "SWEEP_ROUNDS", 2)
    await db.execute("DELETE FROM search_queries")
    await db.execute(
        "INSERT INTO search_queries (id, term, created_at) "
        "SELECT gen_random_uuid(), 't', now() - interval '31 days' FROM generate_series(1, 5)"
    )

    await purge_deleted(db, None)
    assert await db.fetchval("SELECT count(*) FROM search_queries") == 1
    await purge_deleted(db, None)
    assert await db.fetchval("SELECT count(*) FROM search_queries") == 0


async def test_archived_documents_are_hard_deleted_after_30_days(db):
    user = uuid.uuid4()
    await db.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'test', md5(random()::text), 'u')",
        user,
    )

    async def seed(status: str, updated: str) -> dict[str, uuid.UUID]:
        doc, version, export_id, share, proposal = (uuid.uuid4() for _ in range(5))
        await db.execute(
            "INSERT INTO documents (id, user_id, title, kind, template, status, updated_at) "
            f"VALUES ($1, $2, '이력서', 'RESUME', 'SIMPLE', $3, {updated})",
            doc,
            user,
            status,
        )
        await db.execute(
            "INSERT INTO document_versions (id, user_id, document_id, number, content) "
            "VALUES ($1, $2, $3, 1, '{}'::jsonb)",
            version,
            user,
            doc,
        )
        await db.execute(
            "INSERT INTO document_exports (id, user_id, document_id, version_id, format, template, "
            "language, content, blocks, content_hash, status, renderer_version) "
            "VALUES ($1, $2, $3, $4, 'PDF', 'SIMPLE', '', '{}'::jsonb, '[]'::jsonb, 'h', "
            "'READY_TO_RENDER', '1')",
            export_id,
            user,
            doc,
            version,
        )
        await db.execute(
            "INSERT INTO document_shares (id, document_id, version_id, token_hash, created_by) "
            "VALUES ($1, $2, $3, $4, $5)",
            share,
            doc,
            version,
            str(share),
            user,
        )
        await db.execute(
            "INSERT INTO revision_proposals (id, user_id, document_id, source_version_id, "
            "source_revision, selection, replacement, claim_status) "
            "VALUES ($1, $2, $3, $4, 1, '{}'::jsonb, 'x', 'SUPPORTED')",
            proposal,
            user,
            doc,
            version,
        )
        return {
            "documents": doc,
            "document_versions": version,
            "document_exports": export_id,
            "document_shares": share,
            "revision_proposals": proposal,
        }

    old = await seed("ARCHIVED", "now() - interval '31 days'")
    recent = await seed("ARCHIVED", "now() - interval '29 days'")
    active = await seed("DRAFT", "now() - interval '31 days'")

    async def counts(ids: dict[str, uuid.UUID]) -> dict[str, int]:
        return {
            table: int(await db.fetchval(f"SELECT count(*) FROM {table} WHERE id = $1", row_id))
            for table, row_id in ids.items()
        }

    gone = {table: 0 for table in old}
    kept = {table: 1 for table in recent}
    await purge_deleted(db, None)
    assert await counts(old) == gone
    assert await counts(recent) == kept
    assert await counts(active) == kept

    await purge_deleted(db, None)
    assert await counts(old) == gone
    assert await counts(recent) == kept
    assert await counts(active) == kept


async def test_the_30_day_purge_keeps_a_bots_turns_and_deletes_every_other_old_job(db):
    from datetime import datetime, timedelta

    from app.queue.admin import AdminJobs

    now = datetime.now(UTC)
    old = now - timedelta(days=31)
    user, company, bot, thread, web, employer = (uuid.uuid4() for _ in range(6))
    await db.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'u')",
        user, str(user))
    await db.execute("INSERT INTO companies (id, name) VALUES ($1, 'co')", company)
    await db.execute(
        "INSERT INTO bots (id, user_id, kind, company_name, display_name) VALUES ($1, $2, 'company', '모아페이', '모아페이')",
        bot, user)
    await db.execute(
        "INSERT INTO conversations (id, user_id, title, bot_id, company_id) VALUES "
        "($1, $4, 'bot', $2, NULL), ($3, $4, 'web', NULL, NULL), ($5, $4, 'employer', NULL, $6)",
        thread, bot, web, user, employer, company)
    jobs = {
        "bot turn": ("chat", thread), "bot notify": ("notify", thread),
        "web turn": ("chat", web), "employer turn": ("employer_ai", employer),
    }
    ids = {name: uuid.uuid4() for name in jobs}
    for name, (kind, conversation) in jobs.items():
        await db.execute(
            "INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload, conversation_id, "
            "created_at, updated_at) VALUES ($1, $2, 'q:chat', $3, 'DONE', 3, '{}', $4, $5, $5)",
            ids[name], kind, user, conversation, old)
        await db.execute(
            "INSERT INTO chat_events (job_id, type, payload) VALUES ($1, 'approval', '{\"id\": \"card\"}')", ids[name])

    await AdminJobs(db).purge_finished(now)

    left = {row["id"] for row in await db.fetch("SELECT id FROM ai_jobs WHERE user_id = $1", user)}
    assert left == {ids["bot turn"]}
    assert await db.fetchval("SELECT count(*) FROM chat_events WHERE job_id = $1", ids["bot turn"]) == 1


async def test_a_toss_key_alert_reaches_the_operator_after_a_week_and_other_alerts_at_once(db):
    from app.queue.admin import AdminJobs

    async def alert(kind, age):
        company = await db.fetchval("INSERT INTO companies (id, name) VALUES ($1, 'Alert Co') RETURNING id", uuid.uuid4())
        await db.execute(
            "INSERT INTO billing_alerts (id, company_id, kind, reference_id, detail, created_at) "
            "VALUES ($1, $2, $3, $4, 'x', now() - $5::text::interval)",
            uuid.uuid4(), company, kind, str(company), age)

    jobs = AdminJobs(db)
    before = await jobs.open_billing_alerts()
    await alert("TOSS_KEY_DELETE", "6 days")
    assert await jobs.open_billing_alerts() == before
    await alert("TOSS_KEY_DELETE", "8 days")
    await alert("TOSS_STUCK", "1 minute")
    assert await jobs.open_billing_alerts() == before + 2


async def _user(db):
    uid = uuid.uuid4()
    await db.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'a')", uid, str(uid))
    return uid


async def _bot_message(db, user):
    bot, conversation, message = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await db.execute(
        "INSERT INTO bots (id, user_id, kind, company_name, display_name) VALUES ($1, $2, 'company', $3, 'b')",
        bot, user, str(bot))
    await db.execute("INSERT INTO conversations (id, user_id, bot_id) VALUES ($1, $2, $3)", conversation, user, bot)
    await db.execute(
        "INSERT INTO messages (id, user_id, conversation_id, role, text) VALUES ($1, $2, $3, 'ASSISTANT', 't')",
        message, user, conversation)
    return bot, conversation, message


async def test_a_report_outlives_its_message_and_goes_after_three_years():
    # Committed rows: a key of a row written in the same transaction is checked again, which no real delete meets.
    conn = await asyncpg.connect(URL)
    user = await _user(conn)
    try:
        for days in (3 * 366 + 1, 3 * 364):
            bot, _conversation, message = await _bot_message(conn, user)
            await conn.execute(
                "INSERT INTO message_reports (user_id, bot_id, message_id, reason, note, created_at) "
                "VALUES ($1, $2, $3, 'wrong', $4, now() - make_interval(days => $5))",
                user, bot, message, str(days), days)
            await conn.execute("DELETE FROM bots WHERE id = $1", bot)
        await conn.execute(MESSAGE_REPORTS_SQL, RETENTION["report"], 1000)
        left = await conn.fetch("SELECT note, bot_id, message_id FROM message_reports WHERE user_id = $1", user)
        assert [tuple(r) for r in left] == [(str(3 * 364), None, None)]
    finally:
        await conn.execute("DELETE FROM users WHERE id = $1", user)
        # The report goes with the account, also when its answer is gone.
        left = await conn.fetchval("SELECT count(*) FROM message_reports WHERE user_id = $1", user)
        await conn.close()
    assert left == 0


async def test_archived_evidence_goes_after_30_days(db):
    user = await _user(db)
    for title, archived, days in (("old", True, 31), ("recent", True, 29), ("kept", False, 400)):
        await db.execute(
            "INSERT INTO career_evidence (id, user_id, kind, title, source_text, archived, updated_at) "
            "VALUES ($1, $2, 'PROJECT', $3, 'x', $4, now() - make_interval(days => $5))",
            uuid.uuid4(), user, title, archived, days)
    await purge_deleted(db, None)
    left = await db.fetch("SELECT title FROM career_evidence WHERE user_id = $1 ORDER BY title", user)
    assert [r["title"] for r in left] == ["kept", "recent"]


async def test_finished_operations_lose_their_contents_and_keep_the_usage(db):
    user = await _user(db)
    for kind, status, days in (("old", "SUCCEEDED", 31), ("recent", "SUCCEEDED", 29), ("waiting", "NEEDS_INPUT", 31)):
        operation = uuid.uuid4()
        await db.execute(
            "INSERT INTO operations (id, user_id, type, status, result, input_request, updated_at) "
            "VALUES ($1, $2, $3, $4, '{\"a\": 1}', '{\"q\": 1}', now() - make_interval(days => $5))",
            operation, user, kind, status, days)
        await db.execute(
            "INSERT INTO ai_usage (id, user_id, operation_id, provider, model, managed, input_tokens, output_tokens, "
            "cost_micro_credits, status) VALUES ($1, $2, $3, 'OPENAI', 'm', true, 1, 1, 5, 'SETTLED')",
            uuid.uuid4(), user, operation)
    await purge_deleted(db, None)
    rows = await db.fetch(
        "SELECT type, result IS NULL AND input_request IS NULL AS blank FROM operations WHERE user_id = $1", user)
    assert {r["type"]: r["blank"] for r in rows} == {"old": True, "recent": False, "waiting": False}
    assert await db.fetchval("SELECT count(*) FROM ai_usage WHERE user_id = $1", user) == 3


async def test_a_project_run_loses_prompt_device_and_folder_30_days_after_its_end(db):
    user = await _user(db)
    # The run's parents do not matter here.
    await db.execute("SET LOCAL session_replication_role = replica")
    for name, days in (("old", 31), ("recent", 29), ("open", None)):
        await db.execute(
            "INSERT INTO cli_runs (id, user_id, project_id, application_id, provider, working_directory, executable, "
            "prompt, payload_hash, state, device_id, finished_at) VALUES ($1, $2, $1, $1, $3, '/Users/a/b', 'x', 'do it', "
            "'h', 'RUNNING', 'd1', now() - make_interval(days => $4))", uuid.uuid4(), user, name, days)
    await purge_deleted(db, None)
    rows = await db.fetch("SELECT provider, prompt, device_id, working_directory FROM cli_runs WHERE user_id = $1", user)
    kept = ("do it", "d1", "/Users/a/b")
    assert {r["provider"]: tuple(r)[1:] for r in rows} == {"old": ("", None, ""), "recent": kept, "open": kept}


async def test_records_of_bot_checks_go_after_30_days(db):
    user = await _user(db)
    bot, _conversation, _message = await _bot_message(db, user)
    for slot, status, days in (("old", "DONE", 31), ("recent", "FAILED", 29), ("ahead", "QUEUED", 31)):
        await db.execute(
            "INSERT INTO bot_wakeups (user_id, bot_id, dedupe_key, slot_key, scheduled_for, status, updated_at) "
            "VALUES ($1, $2, $3, $4, now(), $5, now() - make_interval(days => $6))",
            user, bot, f"{user}:{slot}", slot, status, days)
    await purge_deleted(db, None)
    left = await db.fetch("SELECT slot_key FROM bot_wakeups WHERE user_id = $1 ORDER BY slot_key", user)
    assert [r["slot_key"] for r in left] == ["ahead", "recent"]


async def test_notification_keys_of_a_purged_user_go_and_do_not_come_back(db):
    gone, live, item = uuid.uuid4(), await _user(db), uuid.uuid4()
    keys = [f"{kind}:{user}:{item}" for user in (gone, live) for kind in ("deadline", "watch:closed", "watch:new")]
    other = f"remind:{item}"
    for key in [*keys, other]:
        await db.execute("INSERT INTO notification_dedupes (dedupe_key, created_at) VALUES ($1, now())", key)
    await purge_deleted(db, None)
    left = await db.fetch("SELECT dedupe_key FROM notification_dedupes WHERE dedupe_key LIKE '%' || $1", str(item))
    assert {r["dedupe_key"] for r in left} == {*keys[3:], other}
    # A live user's removed watch key still comes back (0081).
    await db.execute("DELETE FROM notification_dedupes WHERE dedupe_key = $1", keys[5])
    assert await db.fetchval("SELECT count(*) FROM notification_dedupes WHERE dedupe_key = $1", keys[5]) == 1


def _write_image(path: str) -> None:
    with open(path, "wb") as file:
        file.write(b"x")


async def test_a_purged_users_post_images_and_avatar_are_removed_from_disk(db, tmp_path):
    directory = image_dir(str(tmp_path))
    os.makedirs(directory, exist_ok=True)
    for name, days in (("gone", 31), ("kept", 29)):
        user = uuid.uuid4()
        await db.execute(
            "INSERT INTO users (id, provider, provider_subject, display_name, deletion_requested_at) "
            "VALUES ($1, 'test', md5(random()::text), 'u', now() - make_interval(days => $2))",
            user, days,
        )
        await db.execute(
            "INSERT INTO posts (id, user_id, category, title, body, image_keys) "
            "VALUES ($1, $2, 'dev', 't', 'b', $3::jsonb)",
            uuid.uuid4(), user, json.dumps([f"{name}-post.png"]),
        )
        await db.execute("INSERT INTO profiles (user_id, avatar_key) VALUES ($1, $2)", user, f"{name}-avatar.png")
        for kind in ("post", "avatar"):
            _write_image(os.path.join(directory, f"{name}-{kind}.png"))

    await purge_deleted(db, str(tmp_path))

    assert sorted(os.listdir(directory)) == ["kept-avatar.png", "kept-post.png"]


async def test_expired_codes_and_ownerless_store_payments_go_only_when_due(db):
    user = uuid.uuid4()
    await db.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', md5(random()::text), 'u')",
        user,
    )
    exchange, integration = [str(uuid.uuid4()) for _ in range(2)], [str(uuid.uuid4()) for _ in range(2)]
    for code, other, hours in zip(exchange, integration, (25, 23), strict=True):
        await db.execute(
            "INSERT INTO exchange_codes (code, code_challenge, expires_at) "
            "VALUES ($1, 'c', now() - make_interval(hours => $2))", code, hours,
        )
        await db.execute(
            "INSERT INTO integration_codes (code, user_id, code_challenge, payload, expires_at) "
            "VALUES ($1, $2, 'c', '{}', now() - make_interval(hours => $3))", other, user, hours,
        )
    due, young, owned = (str(uuid.uuid4()) for _ in range(3))
    for chain, owner, age in ((due, None, "5 years 1 day"), (young, None, "5 years -1 day"), (owned, user, "6 years")):
        await db.execute(
            "INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, status, "
            "detached_at) VALUES ($1, $2, 'APP_STORE', $3, 'p', 'EXPIRED', now() - $4::text::interval)",
            uuid.uuid4(), owner, chain, age,
        )

    await purge_deleted(db, None)

    async def left(table, column, values):
        rows = await db.fetch(f"SELECT {column} AS v FROM {table} WHERE {column} = ANY($1::text[])", values)
        return {row["v"] for row in rows}

    assert await left("exchange_codes", "code", exchange) == {exchange[1]}
    assert await left("integration_codes", "code", integration) == {integration[1]}
    assert await left("iap_subscriptions", "original_transaction_id", [due, young, owned]) == {young, owned}


async def test_content_reports_go_after_three_years_and_new_unhandled_ones_are_counted(db):
    user = await _user(db)
    for days, handled in ((3 * 366 + 1, False), (3 * 364, False), (0, False), (0, True)):
        await db.execute(
            "INSERT INTO content_reports (reporter_id, target_type, target_id, reason, note, created_at, handled_at) "
            "VALUES ($1, 'post', $2, 'spam', $3, now() - make_interval(days => $4), CASE WHEN $5 THEN now() END)",
            user, uuid.uuid4(), str(days), days, handled)
    await db.execute(CONTENT_REPORTS_SQL, RETENTION["report"], 1000)
    assert await db.fetchval("SELECT count(*) FROM content_reports WHERE reporter_id = $1", user) == 3
    before = [kind for kind, _ in await AdminJobs(db).new_reports()]
    assert before.count("post") >= 1
    await db.execute("UPDATE content_reports SET handled_at = now() WHERE reporter_id = $1", user)
    assert [kind for kind, _ in await AdminJobs(db).new_reports()].count("post") == before.count("post") - 1


# Rows that name a person and outlive the account, each on purpose: money records (전자상거래법), an invite's and an
# operator alert's history, and the OAuth state of a connection, which goes by its own expiry.
KEPT_WITHOUT_THE_USER = {
    "billing_ledger": "n", "bot_invite_uses": "n", "browser_actions": "n",
    "iap_subscriptions": "n", "ops_alerts": "n", "oauth_states": "",
    # The grant of a purged account waits here until the provider has ended it.
    "oauth_revocations": "",
}


async def test_every_table_that_names_a_user_has_a_decision_for_account_deletion(db):
    rows = await db.fetch(
        "SELECT c.oid::regclass::text AS name, coalesce((SELECT k.confdeltype::text FROM pg_constraint k "
        "WHERE k.contype = 'f' AND k.conrelid = c.oid AND k.conkey = ARRAY[a.attnum] "
        "AND k.confrelid = 'users'::regclass LIMIT 1), '') AS action "
        "FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped "
        "WHERE c.relkind IN ('r', 'p') AND a.attname IN ('user_id', 'owner_user_id') "
        "AND c.relnamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')"
    )
    assert len(rows) > 100
    assert {r["name"]: r["action"] for r in rows if r["action"] != "c"} == KEPT_WITHOUT_THE_USER
    # Any other key on users, whatever its column is called, must not stop the purge.
    stops = await db.fetch(
        "SELECT conrelid::regclass::text AS name FROM pg_constraint "
        "WHERE contype = 'f' AND confrelid = 'users'::regclass AND confdeltype NOT IN ('c', 'n')"
    )
    assert [r["name"] for r in stops] == []


async def seed_person_with_files(conn, days_ago: int) -> tuple[uuid.UUID, list[str]]:
    """An account with one stored object in every place that holds one."""
    ids = {k: uuid.uuid4() for k in ("user", "company", "conversation", "job", "application", "session")}
    mark = str(ids["user"])
    keys = [f"{name}/{mark}" for name in
            ("sources", "applications", "bin", "images", "attachments", "workspace", "code", "publish")]
    source, application, binned, image, attachment, workspace, code, publish = keys
    user = ids["user"]
    for sql, args in (
        ("INSERT INTO users (id, provider, provider_subject, display_name, deletion_requested_at) "
         "VALUES ($1, 'test', $3, 'u', now() - make_interval(days => $2))", (user, days_ago, mark)),
        ("INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, object_key) "
         "VALUES ($1, $2, 'a', 'application/pdf', 1, 'x', 'p', $3)", (uuid.uuid4(), user, source)),
        ("INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) "
         "VALUES ($1, $2, 'co', 'dev', 'posting', 't')", (ids["job"], user)),
        ("INSERT INTO applications (id, user_id, job_id, company, title) VALUES ($1, $2, $3, 'co', 'dev')",
         (ids["application"], user, ids["job"])),
        ("INSERT INTO application_files (id, application_id, file_name, mime_type, size, storage_key, object_key) "
         "VALUES ($1, $2, 'a', 'application/pdf', 1, $3, $3)", (uuid.uuid4(), ids["application"], application)),
        ("INSERT INTO material_bin (user_id, kind, id, deleted_at, snapshot) VALUES ($1, 'file', $2, now(), $3::jsonb)",
         (user, uuid.uuid4(), json.dumps({"object_key": binned}))),
        ("INSERT INTO upload_images (key, user_id, mime_type, object_key, size) VALUES ($2, $1, 'image/png', $3, 1)",
         (user, mark, image)),
        ("INSERT INTO companies (id, name) VALUES ($1, $2)", (ids["company"], mark)),
        ("INSERT INTO conversations (id, user_id) VALUES ($1, $2)", (ids["conversation"], user)),
        ("INSERT INTO conversation_attachments (id, conversation_id, company_id, file_name, mime_type, object_key) "
         "VALUES ($1, $2, $3, 'a', 'application/pdf', $4)",
         (uuid.uuid4(), ids["conversation"], ids["company"], attachment)),
        ("INSERT INTO workspace_files (conversation_id, name, object_key) VALUES ($1, 'a.pdf', $2)",
         (ids["conversation"], workspace)),
        ("INSERT INTO code.code_sessions (id, owner_user_id, title, status) VALUES ($1, $2, 'c', 'completed')",
         (ids["session"], user)),
        ("INSERT INTO code.code_attachments (id, owner_user_id, name, media_type, kind, size_bytes, created_at, object_key) "
         "VALUES ($1, $2, 'a', 'text/plain', 'text', 1, now(), $3)", (uuid.uuid4(), user, code)),
        ("INSERT INTO code.code_publishes (session_id, id, run_id, status, repo_full_name, branch, base_branch, "
         "commit_sha, title, summary, files, diff, diff_truncated, created_at, object_key) "
         "VALUES ($1, $2, $3, 'DISCARDED', 'a/b', 'b', 'main', 'c', 't', 's', '[]', '', false, now(), $4)",
         (ids["session"], uuid.uuid4(), uuid.uuid4(), publish)),
    ):
        await conn.execute(sql, *args)
    return user, keys


async def queued(conn, keys: list[str]) -> list[str]:
    rows = await conn.fetch(
        "SELECT object_key FROM file_purges WHERE object_key = ANY($1::text[]) "
        "UNION ALL SELECT object_key FROM code.code_attachment_purges WHERE object_key = ANY($1::text[])", keys
    )
    return sorted(r["object_key"] for r in rows)


async def test_every_stored_file_of_a_purged_person_is_queued_for_deletion(db):
    _, gone = await seed_person_with_files(db, days_ago=31)
    _, kept = await seed_person_with_files(db, days_ago=29)
    assert await queued(db, gone + kept) == []

    await purge_deleted(db, None)

    assert await queued(db, gone) == sorted(gone)
    assert await queued(db, kept) == []


async def test_a_purge_cut_off_midway_finishes_on_the_next_runs_and_two_at_once_do_it_once():
    # Committed rows on real connections, not the rolled-back one: the two runs have to see each other.
    one, two = await asyncpg.connect(URL), await asyncpg.connect(URL)
    try:
        user, keys = await seed_person_with_files(one, days_ago=31)

        class CutOff:
            """The connection is lost at the first statement after the accounts."""

            async def fetch(self, sql, *args):
                if sql == account_purge.PURGE_SQL:
                    return await one.fetch(sql, *args)
                raise ConnectionError("lost")

            async def execute(self, sql, *args):
                raise ConnectionError("lost")

        other, other_keys = await seed_person_with_files(one, days_ago=29)
        await purge_deleted(CutOff(), None)
        assert await one.fetchval("SELECT count(*) FROM users WHERE id = $1", user) == 0
        await one.execute(
            "UPDATE users SET deletion_requested_at = now() - interval '31 days' WHERE id = $1", other
        )

        await asyncio.gather(purge_deleted(one, None), purge_deleted(two, None))

        assert await one.fetchval("SELECT count(*) FROM users WHERE id = ANY($1::uuid[])", [user, other]) == 0
        assert await queued(one, keys) == sorted(keys)
    finally:
        await one.execute("DELETE FROM companies WHERE name = ANY($1::text[])", [str(user), str(other)])
        for table in ("file_purges", "code.code_attachment_purges"):
            await one.execute(f"DELETE FROM {table} WHERE object_key = ANY($1::text[])", keys + other_keys)
        await one.close()
        await two.close()


async def test_a_purged_account_leaves_its_apple_grant_to_be_revoked_and_a_kept_one_does_not(db):
    async def account(days: int | None) -> uuid.UUID:
        user = await _user(db)
        await db.execute(
            "UPDATE users SET deletion_requested_at = now() - make_interval(days => $2) "
            "WHERE id = $1",
            user, days)
        await db.execute(
            "INSERT INTO apple_sign_in_tokens (user_id, token_ciphertext, token_nonce) "
            "VALUES ($1, 'sealed', 'nonce')", user)
        return user

    # None: the person came back within the 30 days.
    gone, young, back = await account(31), await account(29), await account(None)
    users = [gone, young, back]
    # A grant of another provider that still waits: it does not outlive the account.
    await db.execute(
        "INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, "
        "next_attempt_at) VALUES (gen_random_uuid(), $1, 'google', 'g', 'n', now())", gone)

    # As the servers sign in: the trigger on users runs with the rights of the one who deletes.
    await db.execute("SET LOCAL ROLE push_server")
    await purge_deleted(db, None)
    await db.execute("RESET ROLE")

    tokens = await db.fetch(
        "SELECT user_id FROM apple_sign_in_tokens WHERE user_id = ANY($1::uuid[])", users)
    assert {row["user_id"] for row in tokens} == {young, back}
    waiting = await db.fetch(
        "SELECT user_id, provider, token_ciphertext, token_nonce, attempts, "
        "next_attempt_at <= now() AS due FROM oauth_revocations WHERE user_id = ANY($1::uuid[])",
        users)
    assert [tuple(row) for row in waiting] == [(gone, "apple", b"sealed", b"nonce", 0, True)]
    await db.execute("DELETE FROM oauth_revocations WHERE user_id = $1", gone)
