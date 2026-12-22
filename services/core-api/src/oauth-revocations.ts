import { masterKey } from "./crypto.ts";
import { one, query } from "./db.ts";
import { ts } from "./page.ts";
import { open } from "./token-seal.ts";
import type { CoreEnv, Deps } from "./types.ts";

const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const RETRY_DELAY_MS = 60 * 60 * 1000;
const MAX_ATTEMPTS = 48;
const BATCH = 20;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Google answers 200 for a revoked token and 400 invalid_token once it is already gone. */
export const revokeGoogle = async (fetchImpl: typeof fetch, token: string): Promise<boolean> => {
  try {
    const res = await fetchImpl(REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 200) {return true;}
    if (res.status !== 400) {return false;}
    const body: unknown = await res.json().catch(() => null);
    return isObject(body) && body.error === "invalid_token";
  } catch {
    return false;
  }
};

/** Hourly retry of the tokens a disconnect could not revoke. */
export const retryRevocations = async (deps: Deps, env: CoreEnv, now: Date): Promise<void> => {
  const due = await query(deps.query,
    `SELECT id, user_id, encode(token_ciphertext, 'base64') AS token_ciphertext,
            encode(token_nonce, 'base64') AS token_nonce, attempts
     FROM oauth_revocations
     WHERE provider = 'google' AND next_attempt_at <= $1
     ORDER BY next_attempt_at
     LIMIT ${BATCH}`,
    [ts(now)]);
  if (due.rows.length === 0) {return;}
  let key: CryptoKey | null = null;
  try {
    key = env.TOKEN_ENCRYPTION_KEY ? await masterKey(env.TOKEN_ENCRYPTION_KEY) : null;
  } catch {
    key = null;
  }
  for (const row of due.rows) {
    const id = String(row.id);
    const userId = String(row.user_id);
    const connected = await one(deps.query, "SELECT 1 AS connected FROM google_integrations WHERE user_id = $1", [userId]);
    if (connected) {
      await query(deps.query, "DELETE FROM oauth_revocations WHERE id = $1", [id]);
      continue;
    }
    let token: string | null = null;
    if (key) {
      try {
        token = await open(key, row.token_ciphertext, row.token_nonce, userId, "google");
      } catch {
        token = null;
      }
    }
    if (token !== null && await revokeGoogle(deps.fetch ?? fetch, token)) {
      await query(deps.query, "DELETE FROM oauth_revocations WHERE id = $1", [id]);
      continue;
    }
    const attempts = Number(row.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await query(deps.query, "DELETE FROM oauth_revocations WHERE id = $1", [id]);
      console.error(`oauth revocation ${id} dropped after ${MAX_ATTEMPTS} attempts`);
      continue;
    }
    await query(deps.query,
      "UPDATE oauth_revocations SET attempts = $2, next_attempt_at = $3 WHERE id = $1",
      [id, attempts, ts(new Date(now.getTime() + RETRY_DELAY_MS))]);
  }
};