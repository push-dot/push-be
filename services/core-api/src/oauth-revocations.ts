import { bytesToBase64, masterKey } from "./crypto.ts";
import { one, query } from "./db.ts";
import type { Row } from "./db.ts";
import { GITHUB_USER_PURPOSE, revokeGithubGrant } from "./github-user.ts";
import { ts } from "./page.ts";
import { retryAppleRevoke } from "./routes/apple-auth.ts";
import { open, seal } from "./token-seal.ts";
import type { CoreEnv, Deps } from "./types.ts";

const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const NOTION_REVOKE_URL = "https://api.notion.com/v1/oauth/revoke";
const RETRY_DELAY_MS = 60 * 60 * 1000;
const MAX_ATTEMPTS = 48;
const BATCH = 20;

/** One line per ended revoke. "refused_client" means the provider did not accept our client, not that the grant ended. */
const revokeEnded = (provider: "google" | "notion", answer: "revoked" | "already_gone" | "refused_client"): true => {
  const line = JSON.stringify({ event: "revoke_ended", provider, answer });
  if (answer === "refused_client") {console.error(line);} else {console.info(line);}
  return true;
};

/** Google answers 200 for a revoked token and 400 invalid_token once it is already gone. */
export const revokeGoogle = async (fetchImpl: typeof fetch, token: string): Promise<boolean> => {
  try {
    const res = await fetchImpl(REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 200) {return revokeEnded("google", "revoked");}
    if (res.status !== 400) {return false;}
    const body: unknown = await res.json().catch(() => null);
    const gone = typeof body === "object" && body !== null && "error" in body && body.error === "invalid_token";
    return gone && revokeEnded("google", "already_gone");
  } catch {
    return false;
  }
};

/** Notion answers 200 for a revoked token, 401 when the client is not allowed, 400 invalid_grant once it is gone. */
export const revokeNotion = async (
  fetchImpl: typeof fetch,
  clientId: string,
  clientSecret: string,
  token: string,
): Promise<boolean> => {
  try {
    const basic = bytesToBase64(new TextEncoder().encode(`${clientId}:${clientSecret}`));
    const res = await fetchImpl(NOTION_REVOKE_URL, {
      method: "POST",
      headers: {
        authorization: "Basic " + basic,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 200) {return revokeEnded("notion", "revoked");}
    if (res.status === 401) {return revokeEnded("notion", "refused_client");}
    if (res.status !== 400) {return false;}
    const body: unknown = await res.json().catch(() => null);
    const gone = typeof body === "object" && body !== null && "error" in body && body.error === "invalid_grant";
    return gone && revokeEnded("notion", "already_gone");
  } catch {
    return false;
  }
};

const revoke = async (deps: Deps, env: CoreEnv, now: Date, key: CryptoKey, row: Row): Promise<boolean> => {
  const provider = String(row.provider);
  const userId = String(row.user_id);
  const purpose = provider === "github" ? GITHUB_USER_PURPOSE : provider;
  const token = await open(key, row.token_ciphertext, row.token_nonce, userId, purpose);
  if (provider === "apple") {return retryAppleRevoke({ deps, env, now }, token);}
  if (provider === "github") {
    return revokeGithubGrant({ deps, env, now }, token, async (refreshToken) => {
      const next = await seal(key, refreshToken, userId, purpose);
      await query(deps.query,
        "UPDATE oauth_revocations SET token_ciphertext = decode($2, 'base64'), token_nonce = decode($3, 'base64') WHERE id = $1",
        [String(row.id), next.ct, next.nonce]);
    });
  }
  if (provider === "notion") {
    return Boolean(env.NOTION_CLIENT_ID && env.NOTION_CLIENT_SECRET)
      && await revokeNotion(deps.fetch ?? fetch, env.NOTION_CLIENT_ID ?? "", env.NOTION_CLIENT_SECRET ?? "", token);
  }
  return revokeGoogle(deps.fetch ?? fetch, token);
};

const keyOf = async (env: CoreEnv): Promise<CryptoKey | null> => {
  try {
    return env.TOKEN_ENCRYPTION_KEY ? await masterKey(env.TOKEN_ENCRYPTION_KEY) : null;
  } catch {
    return null;
  }
};

const DUE = `SELECT id, user_id, provider, encode(token_ciphertext, 'base64') AS token_ciphertext,
            encode(token_nonce, 'base64') AS token_nonce, attempts
     FROM oauth_revocations`;

/** One waiting revocation: ended, put off while the provider is still connected, or counted for another try. */
const retryOne = async (deps: Deps, env: CoreEnv, now: Date, key: CryptoKey | null, row: Row): Promise<void> => {
  const id = String(row.id);
  const userId = String(row.user_id);
  const provider = String(row.provider);
  if (provider === "apple") {
    // Restored: the person kept the account, so the grant stays.
    const kept = await one(deps.query, "SELECT 1 AS kept FROM users WHERE id = $1 AND deletion_requested_at IS NULL", [userId]);
    if (kept) {
      await query(deps.query, "DELETE FROM oauth_revocations WHERE id = $1", [id]);
      return;
    }
  } else if (provider === "notion" || provider === "github") {
    // Connected again: ending the old grant would end the new one too.
    const connected = await one(deps.query,
      `SELECT 1 AS connected FROM ${provider === "notion" ? "notion_connections" : "github_user_tokens"} WHERE user_id = $1`, [userId]);
    if (connected) {
      await query(deps.query, "DELETE FROM oauth_revocations WHERE id = $1", [id]);
      return;
    }
  } else {
    // Revoking one Google token can end every grant of the user for our app, so wait while
    // either Google connection (Calendar/Gmail or Drive) still exists.
    const calendar = await one(deps.query,
      "SELECT 1 AS connected FROM google_integrations WHERE user_id = $1", [userId]);
    const drive = calendar ? null : await one(deps.query,
      "SELECT 1 AS connected FROM google_drive_connections WHERE user_id = $1", [userId]);
    if (calendar || drive) {
      await query(deps.query,
        "UPDATE oauth_revocations SET next_attempt_at = $2 WHERE id = $1",
        [id, ts(new Date(now.getTime() + RETRY_DELAY_MS))]);
      return;
    }
  }
  let revoked: boolean;
  if (key) {
    try {
      revoked = await revoke(deps, env, now, key, row);
    } catch {
      revoked = false;
    }
  } else {
    revoked = false;
  }
  if (revoked) {
    await query(deps.query, "DELETE FROM oauth_revocations WHERE id = $1", [id]);
    return;
  }
  const attempts = Number(row.attempts ?? 0) + 1;
  if (attempts >= MAX_ATTEMPTS) {
    await query(deps.query, "DELETE FROM oauth_revocations WHERE id = $1", [id]);
    console.error(`oauth revocation ${id} dropped after ${MAX_ATTEMPTS} attempts`);
    return;
  }
  await query(deps.query,
    "UPDATE oauth_revocations SET attempts = $2, next_attempt_at = $3 WHERE id = $1",
    [id, attempts, ts(new Date(now.getTime() + RETRY_DELAY_MS))]);
};

/** Hourly: ends the grants a disconnect could not end at once, and every grant of a deleted account. */
export const retryRevocations = async (deps: Deps, env: CoreEnv, now: Date): Promise<void> => {
  const due = await query(deps.query,
    `${DUE}
     WHERE next_attempt_at <= $1
     ORDER BY next_attempt_at
     LIMIT ${BATCH}`,
    [ts(now)]);
  if (due.rows.length === 0) {return;}
  const key = await keyOf(env);
  for (const row of due.rows) {
    await retryOne(deps, env, now, key, row);
  }
};

/**
 * The last Google connection is gone: this user's older waiting grants end now, not at the next hourly run.
 * Side by side, so the answer waits one Google timeout at most; with waitUntil it does not wait at all.
 */
export const endOlderGoogle = async (deps: Deps, env: CoreEnv, now: Date, userId: string, ownId: string): Promise<void> => {
  const work = (async () => {
    const older = await query(deps.query,
      `${DUE} WHERE user_id = $1 AND provider = 'google' AND id <> $2 ORDER BY created_at DESC LIMIT ${BATCH}`,
      [userId, ownId]);
    const key = await keyOf(env);
    await Promise.all(older.rows.map((row) => retryOne(deps, env, now, key, row)));
  })().catch(() => {
    // The rows are due, so the hourly run takes them.
    console.error("older google revocations not ended");
  });
  if (!deps.waitUntil) {return work;}
  deps.waitUntil(work);
};
