import { query } from "./db.ts";
import type { Query } from "./db.ts";
import { ts } from "./page.ts";

// The refresh token ends the whole grant, so it is the one kept; a grant without one keeps its access token.
const queueFrom = (table: string, provider: "google" | "github"): string =>
  `INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, attempts, next_attempt_at, created_at)
   SELECT gen_random_uuid(), user_id, '${provider}', COALESCE(refresh_ciphertext, access_ciphertext),
          CASE WHEN refresh_ciphertext IS NULL THEN access_nonce ELSE refresh_nonce END, 0, $2::timestamptz, $2::timestamptz
   FROM ${table} WHERE user_id = $1`;

const CLEAR: ReadonlyArray<string> = [
  "DELETE FROM google_messages WHERE user_id = $1",
  "DELETE FROM calendar_events WHERE user_id = $1 AND source = 'GOOGLE'",
  "DELETE FROM google_calendar_channels WHERE user_id = $1",
  "DELETE FROM calendar_changes WHERE user_id = $1",
  "DELETE FROM google_integrations WHERE user_id = $1",
  // The trigger on sources removes their rag_nodes.
  "DELETE FROM sources WHERE user_id = $1 AND origin IN ('GOOGLE_DRIVE', 'NOTION')",
  "DELETE FROM google_drive_files WHERE user_id = $1",
  "DELETE FROM google_drive_connections WHERE user_id = $1",
  "DELETE FROM notion_page_selections WHERE user_id = $1",
  "DELETE FROM notion_connections WHERE user_id = $1",
  "DELETE FROM github_user_tokens WHERE user_id = $1",
  // Codes and states of a connection that was still being made.
  "DELETE FROM integration_codes WHERE user_id = $1",
  "DELETE FROM oauth_states WHERE user_id = $1",
];

/**
 * Account deletion: every connected service goes at once, inside the caller's transaction and without a network
 * call. The hourly retryRevocations ends the grants at Google, Notion and GitHub. The GitHub App stays installed:
 * an organisation shares it, so only this user's link to it ends.
 */
export const endAllConnections = async (q: Query, userId: string, now: Date): Promise<void> => {
  const at = ts(now);
  await query(q, queueFrom("google_integrations", "google"), [userId, at]);
  await query(q, queueFrom("google_drive_connections", "google"), [userId, at]);
  // Notion ends a grant by its access token, like the disconnect does.
  await query(q,
    `INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, attempts, next_attempt_at, created_at)
     SELECT gen_random_uuid(), user_id, 'notion', access_ciphertext, access_nonce, 0, $2::timestamptz, $2::timestamptz
     FROM notion_connections WHERE user_id = $1`, [userId, at]);
  await query(q, queueFrom("github_user_tokens", "github"), [userId, at]);
  for (const sql of CLEAR) {await query(q, sql, [userId]);}
  await query(q, "UPDATE github_installations SET deleted_at = $2 WHERE user_id = $1 AND deleted_at IS NULL", [userId, at]);
  await query(q, "UPDATE connection_consents SET withdrawn_at = $2 WHERE user_id = $1 AND withdrawn_at IS NULL", [userId, at]);
};
