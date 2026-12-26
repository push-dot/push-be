// A throwaway staging account made directly in the database. Each user of this module has its own subject prefix,
// so that no run deletes the running account of another.
import { createHash, randomBytes, randomUUID } from "node:crypto";

export type Db = (text: string, params: Array<unknown>) => Promise<Array<Record<string, unknown>>>;

const CREATE_ACCOUNT = `WITH u AS (INSERT INTO users (id, provider, provider_subject, display_name, locale, plan, created_at) VALUES ($1,'test',$2,$7,'ko',$8,now()) RETURNING id),
  rt AS (INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, revoked_at, created_at, login_at) SELECT $3,u.id,$4,now() + interval '1 hour',NULL,now(),now() FROM u RETURNING id),
  a AS (INSERT INTO access_tokens (id, user_id, token_hash, refresh_token_id, expires_at, created_at) SELECT $5,$1,$6,rt.id,now() + interval '15 minutes',now() FROM rt)
  INSERT INTO bot_access (user_id, status, source, created_at, admitted_at) SELECT u.id,'ADMITTED','STAFF',now(),now() FROM u`;
// Rows that belong to the account go with it; the database queues its files for deletion.
const deleteAccounts = (prefix: string): string =>
  `DELETE FROM users WHERE provider = 'test' AND provider_subject LIKE '${prefix}%' AND (provider_subject = $1 OR created_at < now() - interval '1 hour')`;
const LEFT = "SELECT count(*)::int AS n FROM users WHERE provider = 'test' AND provider_subject = $1";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export async function createAccount(db: Db, account: { subject: string; name: string; plan: "FREE" | "PRO" }) {
  const userId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const refreshToken = randomBytes(32).toString("base64url");
  await db(CREATE_ACCOUNT,
    [userId, account.subject, randomUUID(), sha256(refreshToken), randomUUID(), sha256(token), account.name, account.plan]);
  return { userId, token, refreshToken };
}

/** Deletes this account and leftovers of its prefix older than one hour. False, with a line, when that did not work. */
export async function deleteAccount(db: Db, prefix: string, subject: string, log: (line: string) => void): Promise<boolean> {
  try {
    await db(deleteAccounts(prefix), [subject]);
    const [row] = await db(LEFT, [subject]);
    if (Number(row?.n) === 0) {return true;}
    log("MISS clean-up left an account");
  } catch {
    log("MISS clean-up failed");
  }
  return false;
}
