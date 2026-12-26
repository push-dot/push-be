"""Deletes what the privacy policy says is deleted, once its retention period ends.

Called from the dispatcher maintenance loop. Every statement deletes by a time
condition, so running it again deletes nothing new.
"""

import asyncio
import logging
import os
from collections import Counter
from collections.abc import Awaitable, Callable, Iterable
from pathlib import Path
from typing import Any

from app.infrastructure.images import image_dir
from app.workers.handlers.notify import ExpoUnavailable, data_for

logger = logging.getLogger(__name__)

# Retention periods, one row per line of the 개인정보처리방침 보관 기간 table.
# Change the policy text in the same change. Values are Postgres interval text.
RETENTION = {
    "account": "30 days",        # users: after DELETE /me (deletion_requested_at)
    "company": "30 days",        # companies: after the sole admin deletes the account
    "phone_code": "30 days",     # phone_codes: after the SMS was sent
    "expired_token": "1 day",    # login, OAuth, email and invite tokens: after expires_at
    "idempotency_key": "1 day",  # idempotency_keys and their cached responses: after created_at
    "search_query": "30 days",   # search_queries (term only, no user): after created_at
    "email_signup": "1 day",     # unverified email signups with no live verify mail left
    "payment": "5 years",        # payment records whose owner was purged (전자상거래법)
    "post_view": "2 days",       # post_views (who read which post which day, to count once): after viewed_on
    "report": "3 years",         # offer_reports, message_reports, content_reports (전자상거래법 불만·분쟁 기록)
    "document": "30 days",      # deleted materials: archived documents and evidence, links, material_bin rows
    "finished_work": "30 days",  # contents of finished operations, project runs and Bot checks: after they ended
    "orphan_dedupe": "0 days",   # notification_dedupes keys that name a purged user
    "profile_change": "30 days",  # profile_changes: the values kept for 되돌리기, after the change
    "memory_tombstone": "30 days",  # user_memory_tombstones (a keyed hash): after the user deleted the memory
    "hidden_suggestion": "0 days",  # check_feedback: after expires_at, 30 days after the user hid it
    "conversation_memory": "365 days",  # conversation_memories (Bot 대화 기억): after created_at
}

# Foreign keys cascade from users (migration 0018); workspace_files cascades from
# conversations (migration 0053).
# Returns the image keys (post images, avatar) the deleted users owned.
PURGE_SQL = (
    "WITH gone AS (SELECT id FROM users "
    "WHERE deletion_requested_at < now() - $1::text::interval LIMIT 50 "
    # Locked rows are rechecked, so a cancelled deletion is left; one in use waits for the next pass.
    "FOR UPDATE SKIP LOCKED), "
    "images AS (SELECT jsonb_array_elements_text(image_keys) AS key FROM posts "
    "WHERE user_id IN (SELECT id FROM gone) AND jsonb_typeof(image_keys) = 'array' "
    "UNION SELECT avatar_key FROM profiles "
    "WHERE user_id IN (SELECT id FROM gone) AND avatar_key IS NOT NULL), "
    # The same statement as the delete, which takes the token with it: neither happens alone.
    "apple AS (INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, "
    "token_nonce, attempts, next_attempt_at, created_at) "
    "SELECT gen_random_uuid(), user_id, 'apple', token_ciphertext, token_nonce, 0, now(), now() "
    "FROM apple_sign_in_tokens WHERE user_id IN (SELECT id FROM gone)), "
    "users_deleted AS (DELETE FROM users WHERE id IN (SELECT id FROM gone)) "
    "SELECT key FROM images"
)

# Company rows cascade from companies (migrations 0019, 0028): members, invites,
# postings and their views and bookmarks, employer conversations with their messages
# and attachments, reviews, interview kits and rag_nodes. Payment rows keep their
# amounts with company_id NULL. The rows without a foreign key go first:
# conversation files and the logo upload.
# fits is redundant after 0048: posting_fit_cache.posting_id references job_postings
# ON DELETE CASCADE, so deleting the company already removes those rows. Left in
# place; deleting them first is harmless.
# Returns the logo keys.
COMPANY_PURGE_SQL = (
    "WITH gone AS (SELECT id, logo_key FROM companies "
    "WHERE deletion_requested_at < now() - $1::text::interval LIMIT 50 "
    "FOR UPDATE SKIP LOCKED), "
    "fits AS (DELETE FROM posting_fit_cache WHERE posting_id IN "
    "(SELECT id FROM job_postings WHERE company_id IN (SELECT id FROM gone))), "
    "logos AS (DELETE FROM upload_images WHERE key IN (SELECT logo_key FROM gone)), "
    "companies_deleted AS (DELETE FROM companies WHERE id IN (SELECT id FROM gone)) "
    "SELECT logo_key AS key FROM gone WHERE logo_key IS NOT NULL"
)

# Sweeps delete at most SWEEP_BATCH rows ($2) per statement, SWEEP_ROUNDS times per pass.
# The pass holds the dispatcher lock, so a backlog (the first run) drains over several passes.
SWEEP_BATCH = 5000
SWEEP_ROUNDS = 10

PHONE_CODES_SQL = (
    "DELETE FROM phone_codes WHERE ctid IN (SELECT ctid FROM phone_codes "
    "WHERE sent_at < now() - $1::text::interval LIMIT $2)"
)
OAUTH_STATES_SQL = (
    "DELETE FROM oauth_states WHERE ctid IN (SELECT ctid FROM oauth_states "
    "WHERE expires_at < now() - $1::text::interval LIMIT $2)"
)
EXCHANGE_CODES_SQL = (
    "DELETE FROM exchange_codes WHERE ctid IN (SELECT ctid FROM exchange_codes "
    "WHERE expires_at < now() - $1::text::interval LIMIT $2)"
)
INTEGRATION_CODES_SQL = (
    "DELETE FROM integration_codes WHERE ctid IN (SELECT ctid FROM integration_codes "
    "WHERE expires_at < now() - $1::text::interval LIMIT $2)"
)
EMAIL_TOKENS_SQL = (
    "DELETE FROM email_tokens WHERE ctid IN (SELECT ctid FROM email_tokens "
    "WHERE expires_at < now() - $1::text::interval LIMIT $2)"
)
# Mail codes of every purpose: signup, contact address, company address.
MAIL_CODES_SQL = (
    "DELETE FROM contact_email_codes WHERE ctid IN (SELECT ctid FROM contact_email_codes "
    "WHERE expires_at < now() - $1::text::interval LIMIT $2)"
)
# The policy deletes invites that expired unaccepted; an accepted one goes with its company.
INVITES_SQL = (
    "DELETE FROM company_invites WHERE ctid IN (SELECT ctid FROM company_invites "
    "WHERE accepted_at IS NULL AND expires_at < now() - $1::text::interval LIMIT $2)"
)
# A refresh token's access tokens cascade with it.
REFRESH_TOKENS_SQL = (
    "DELETE FROM refresh_tokens WHERE ctid IN (SELECT ctid FROM refresh_tokens "
    "WHERE expires_at < now() - $1::text::interval LIMIT $2)"
)
ACCESS_TOKENS_SQL = (
    "DELETE FROM access_tokens WHERE ctid IN (SELECT ctid FROM access_tokens "
    "WHERE expires_at < now() - $1::text::interval LIMIT $2)"
)
# Idempotent replays only matter while a client retries.
IDEMPOTENCY_SQL = (
    "DELETE FROM idempotency_keys WHERE ctid IN (SELECT ctid FROM idempotency_keys "
    "WHERE created_at < now() - $1::text::interval LIMIT $2)"
)
# Trending searches read the last 7 days (core-api routes/search.ts).
SEARCHES_SQL = (
    "DELETE FROM search_queries WHERE ctid IN (SELECT ctid FROM search_queries "
    "WHERE created_at < now() - $1::text::interval LIMIT $2)"
)
# A resend issues a new verify token, so a signup with a live token is kept.
EMAIL_SIGNUPS_SQL = (
    "DELETE FROM email_signups WHERE ctid IN (SELECT s.ctid FROM email_signups s "
    "WHERE s.created_at < now() - $1::text::interval "
    "AND NOT EXISTS (SELECT 1 FROM email_tokens t "
    "WHERE t.signup_id = s.id AND t.expires_at > now()) LIMIT $2)"
)
# Balances are read from the ledger, so rows of a live account or company stay.
# The owner links go NULL when the account or company is purged (0018, 0028, 0155).
IAP_PAYMENTS_SQL = (
    "DELETE FROM iap_subscriptions WHERE ctid IN (SELECT ctid FROM iap_subscriptions "
    "WHERE user_id IS NULL AND detached_at < now() - $1::text::interval LIMIT $2)"
)
TOSS_PAYMENTS_SQL = (
    "DELETE FROM toss_orders WHERE ctid IN (SELECT ctid FROM toss_orders "
    "WHERE company_id IS NULL AND detached_at < now() - $1::text::interval LIMIT $2)"
)
PAYMENTS_SQL = (
    "DELETE FROM billing_ledger WHERE ctid IN (SELECT ctid FROM billing_ledger "
    "WHERE user_id IS NULL AND company_id IS NULL "
    "AND created_at < now() - $1::text::interval LIMIT $2)"
)
REPORTS_SQL = (
    "DELETE FROM offer_reports WHERE ctid IN (SELECT ctid FROM offer_reports "
    "WHERE created_at < now() - $1::text::interval LIMIT $2)"
)
MESSAGE_REPORTS_SQL = (
    "DELETE FROM message_reports WHERE ctid IN (SELECT ctid FROM message_reports "
    "WHERE created_at < now() - $1::text::interval LIMIT $2)"
)
CONTENT_REPORTS_SQL = (
    "DELETE FROM content_reports WHERE ctid IN (SELECT ctid FROM content_reports "
    "WHERE created_at < now() - $1::text::interval LIMIT $2)"
)
# A hiding whose end date passed is taken off and its author told, in one statement, so once. Readers already see the
# thing again: core-api compares hidden_until with the clock.
UNHIDE_SQL = (
    "WITH posts_shown AS (UPDATE posts SET hidden_at = NULL, hidden_until = NULL "
    "WHERE hidden_at IS NOT NULL AND hidden_until <= now() RETURNING id, user_id), "
    "comments_shown AS (UPDATE post_comments SET hidden_at = NULL, hidden_until = NULL "
    "WHERE hidden_at IS NOT NULL AND hidden_until <= now() RETURNING id, post_id, user_id, deleted_at), "
    "shown AS ("
    "SELECT user_id, '글을 다시 보여 드려요' AS ko, 'Your post is visible again' AS en, "
    "jsonb_build_object('kind', 'post', 'id', id) AS target FROM posts_shown "
    "UNION ALL SELECT user_id, '댓글을 다시 보여 드려요', 'Your comment is visible again', "
    "jsonb_build_object('kind', 'post', 'id', post_id, 'commentId', id) FROM comments_shown WHERE deleted_at IS NULL) "
    "INSERT INTO notifications (id, user_id, type, title, body, target, read_at, created_at, source) "
    "SELECT gen_random_uuid(), s.user_id, 'NOTICE', CASE WHEN u.locale LIKE 'en%' THEN s.en ELSE s.ko END, "
    "CASE WHEN u.locale LIKE 'en%' THEN 'The hiding period is over, so other people can see it again.' "
    "ELSE '가린 기간이 끝나서 다른 사람도 다시 볼 수 있어요.' END, s.target, NULL, now(), 'push' "
    "FROM shown s JOIN users u ON u.id = s.user_id AND u.deletion_requested_at IS NULL "
    "RETURNING id, user_id, title, body, target"
)
UNHIDE_DEVICES_SQL = "SELECT token, app FROM user_devices WHERE user_id = $1 AND app = 'push'"


async def unhide(pool: Any, push: Callable[..., Awaitable[object]] | None) -> None:
    """Called from the existing cron, beside purge_deleted."""
    if pool is None:
        return
    for note in await pool.fetch(UNHIDE_SQL):
        if push is None:
            continue
        messages = [{"app": row["app"], "to": row["token"], "title": note["title"], "body": note["body"],
                     "data": data_for(row["app"], note["target"])}
                    for row in await pool.fetch(UNHIDE_DEVICES_SQL, note["user_id"])]
        if not messages:
            continue
        try:
            if await push(messages, Counter()):
                await pool.execute("UPDATE notifications SET pushed_at = now() WHERE id = $1", note["id"])
        except ExpoUnavailable:
            # The notice is in the list already; only the push is lost.
            logger.warning("unhide notice push failed")


POST_VIEWS_SQL = (
    "DELETE FROM post_views WHERE ctid IN (SELECT ctid FROM post_views "
    "WHERE viewed_on < (now() AT TIME ZONE 'Asia/Seoul')::date - $1::text::interval LIMIT $2)"
)
# Archive (core-api documents.ts) only sets status = ARCHIVED. After the retention
# period the row is hard-deleted. Versions, exports, shares and revision proposals
# reference the document or its versions with ON DELETE CASCADE, so one parent
# delete removes them in FK order. A second pass matches nothing.
DOCUMENTS_SQL = (
    "DELETE FROM documents WHERE ctid IN (SELECT ctid FROM documents "
    "WHERE status = 'ARCHIVED' AND updated_at < now() - $1::text::interval LIMIT $2)"
)
# A deleted link keeps its row with deleted_at set (core-api me.ts, materials.ts), and a
# deleted file or bookmark waits in material_bin (materials.ts): 되돌리기 works until then.
LINKS_SQL = (
    "DELETE FROM user_links WHERE ctid IN (SELECT ctid FROM user_links "
    "WHERE deleted_at < now() - $1::text::interval LIMIT $2)"
)
MATERIAL_BIN_SQL = (
    "DELETE FROM material_bin WHERE ctid IN (SELECT ctid FROM material_bin "
    "WHERE deleted_at < now() - $1::text::interval LIMIT $2)"
)

# Archive (core-api evidence.ts) only sets the flag; the vectors cascade. An archived row never changes again.
EVIDENCE_SQL = (
    "DELETE FROM career_evidence WHERE ctid IN (SELECT ctid FROM career_evidence "
    "WHERE archived AND updated_at < now() - $1::text::interval LIMIT $2)"
)
# The row stays, because the month's ai_usage rows cascade from it; what the user and the AI wrote goes.
OPERATIONS_SQL = (
    "UPDATE operations SET result = NULL, error = NULL, input_request = NULL, pending_payload = NULL "
    "WHERE ctid IN (SELECT ctid FROM operations WHERE status NOT IN ('QUEUED', 'RUNNING', 'NEEDS_INPUT') "
    "AND updated_at < now() - $1::text::interval AND (result IS NOT NULL OR error IS NOT NULL "
    "OR input_request IS NOT NULL OR pending_payload IS NOT NULL) LIMIT $2)"
)
# The row stays for the run's credits and evidence.
PROJECT_RUNS_SQL = (
    "UPDATE cli_runs SET prompt = '', device_id = NULL, working_directory = '' "
    "WHERE ctid IN (SELECT ctid FROM cli_runs WHERE finished_at < now() - $1::text::interval "
    "AND (prompt <> '' OR device_id IS NOT NULL OR working_directory <> '') LIMIT $2)"
)
# The limits a day and the event checks look back one day at most (core-api routines.ts, event-wakeups.ts).
WAKEUPS_SQL = (
    "DELETE FROM bot_wakeups WHERE ctid IN (SELECT ctid FROM bot_wakeups "
    "WHERE status NOT IN ('QUEUED', 'RUNNING') AND updated_at < now() - $1::text::interval LIMIT $2)"
)
# The keys with a user id: deadline:<user>:.., watch:closed:<user>:.., watch:new:<user>:.. (core-api notification-briefing.ts, notification-watches.ts).
ORPHAN_DEDUPES_SQL = (
    "DELETE FROM notification_dedupes WHERE dedupe_key IN (SELECT d.dedupe_key FROM notification_dedupes d "
    "WHERE d.dedupe_key ~ '^(deadline|watch:closed|watch:new):[0-9a-f-]{36}:' "
    "AND d.created_at <= now() - $1::text::interval AND NOT EXISTS (SELECT 1 FROM users u "
    "WHERE u.id::text = substring(d.dedupe_key from '^(?:deadline|watch:closed|watch:new):([0-9a-f-]{36}):')) LIMIT $2)"
)

PROFILE_CHANGES_SQL = (
    "DELETE FROM profile_changes WHERE ctid IN (SELECT ctid FROM profile_changes "
    "WHERE created_at < now() - $1::text::interval LIMIT $2)"
)

# The thread itself stays; only its recall copy ages out.
MEMORY_TOMBSTONES_SQL = (
    "DELETE FROM user_memory_tombstones WHERE ctid IN (SELECT ctid FROM user_memory_tombstones "
    "WHERE created_at < now() - $1::text::interval LIMIT $2)"
)
CHECK_FEEDBACK_SQL = (
    "DELETE FROM check_feedback WHERE ctid IN (SELECT ctid FROM check_feedback "
    "WHERE expires_at < now() - $1::text::interval LIMIT $2)"
)
CONVERSATION_MEMORIES_SQL = (
    "DELETE FROM conversation_memories WHERE ctid IN (SELECT ctid FROM conversation_memories "
    "WHERE created_at < now() - $1::text::interval LIMIT $2)"
)


def remove_images(storage_dir: str, keys: Iterable[str]) -> None:
    """Removes the image files of deleted accounts. A file that stays is listed for the next pass,
    since nothing else names it once its account is gone."""
    # shortcut: only clears this host's disk; delete from R2 too when images move there.
    directory = image_dir(storage_dir)
    waiting = os.path.join(storage_dir, "images-to-remove")
    try:
        with open(waiting, encoding="utf-8") as listed:
            earlier = listed.read().split()
    except FileNotFoundError:
        earlier = []
    left: list[str] = []
    failed: Counter[str] = Counter()
    for key in dict.fromkeys([*earlier, *keys]):
        if os.path.basename(key) != key:
            continue
        try:
            Path(directory, key).unlink(missing_ok=True)
        except OSError as exc:
            left.append(key)
            failed[type(exc).__name__] += 1
    for name, count in failed.items():
        logger.warning("%s images of deleted accounts not removed: %s", count, name)
    if left:
        with open(waiting + ".new", "w", encoding="utf-8") as listed:
            listed.write("\n".join(left))
        os.replace(waiting + ".new", waiting)
    elif earlier:
        os.remove(waiting)


async def _purge(pool: Any, sql: str, period: str) -> list[str]:
    try:
        rows = await pool.fetch(sql, RETENTION[period])
    except Exception as exc:
        logger.warning("%s purge failed; are the migrations applied? err=%s", period, exc)
        return []
    return [r["key"] for r in rows]


async def _sweep(pool: Any, sql: str, period: str) -> None:
    try:
        for _ in range(SWEEP_ROUNDS):
            tag = await pool.execute(sql, RETENTION[period], SWEEP_BATCH)
            # A short batch ("DELETE n", "UPDATE n") means nothing past the period is left.
            if not tag or int(tag.split()[-1]) < SWEEP_BATCH:
                return
    except Exception as exc:
        logger.warning("%s sweep failed; are the migrations applied? err=%s", period, exc)


# D6: 전자상거래법 5-year retention of payment records after the owner is gone
async def sweep_payment_records(pool: Any) -> None:
    await _sweep(pool, IAP_PAYMENTS_SQL, "payment")
    await _sweep(pool, TOSS_PAYMENTS_SQL, "payment")
    await _sweep(pool, PAYMENTS_SQL, "payment")


async def purge_deleted(pool: Any, storage_dir: str | None) -> None:
    """Called from the existing cron."""
    if pool is None:
        return
    keys = await _purge(pool, PURGE_SQL, "account")
    keys += await _purge(pool, COMPANY_PURGE_SQL, "company")
    await _sweep(pool, PHONE_CODES_SQL, "phone_code")
    await _sweep(pool, OAUTH_STATES_SQL, "expired_token")
    await _sweep(pool, EXCHANGE_CODES_SQL, "expired_token")
    await _sweep(pool, INTEGRATION_CODES_SQL, "expired_token")
    await _sweep(pool, EMAIL_TOKENS_SQL, "expired_token")
    await _sweep(pool, MAIL_CODES_SQL, "expired_token")
    await _sweep(pool, INVITES_SQL, "expired_token")
    await _sweep(pool, REFRESH_TOKENS_SQL, "expired_token")
    await _sweep(pool, ACCESS_TOKENS_SQL, "expired_token")
    await _sweep(pool, IDEMPOTENCY_SQL, "idempotency_key")
    await _sweep(pool, SEARCHES_SQL, "search_query")
    await _sweep(pool, EMAIL_SIGNUPS_SQL, "email_signup")
    await sweep_payment_records(pool)
    await _sweep(pool, REPORTS_SQL, "report")
    await _sweep(pool, MESSAGE_REPORTS_SQL, "report")
    await _sweep(pool, CONTENT_REPORTS_SQL, "report")
    await _sweep(pool, POST_VIEWS_SQL, "post_view")
    await _sweep(pool, DOCUMENTS_SQL, "document")
    await _sweep(pool, EVIDENCE_SQL, "document")
    await _sweep(pool, OPERATIONS_SQL, "finished_work")
    await _sweep(pool, PROJECT_RUNS_SQL, "finished_work")
    await _sweep(pool, WAKEUPS_SQL, "finished_work")
    await _sweep(pool, ORPHAN_DEDUPES_SQL, "orphan_dedupe")
    await _sweep(pool, LINKS_SQL, "document")
    await _sweep(pool, MATERIAL_BIN_SQL, "document")
    await _sweep(pool, PROFILE_CHANGES_SQL, "profile_change")
    await _sweep(pool, MEMORY_TOMBSTONES_SQL, "memory_tombstone")
    await _sweep(pool, CHECK_FEEDBACK_SQL, "hidden_suggestion")
    await _sweep(pool, CONVERSATION_MEMORIES_SQL, "conversation_memory")
    if storage_dir:
        # Up to 50 users' files: keep the unlinks off the event loop.
        await asyncio.to_thread(remove_images, storage_dir, keys)
