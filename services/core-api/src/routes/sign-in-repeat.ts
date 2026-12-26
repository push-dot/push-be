import { hmacSha256Hex } from "../crypto.ts";
import { one, query } from "../db.ts";
import type { Row } from "../db.ts";
import { data, noContent, parseUuid } from "../http.ts";
import { readObject } from "./recruiting-shared.ts";
import { SIGN_IN_REPEAT_MS, conflict, purgeSignInRepeats } from "../sign-in-repeat.ts";
import type { Claim } from "../sign-in-repeat.ts";
import type { Ctx } from "../types.ts";
import { issueEmailToken } from "./email-auth.ts";
import { issue } from "./auth-session.ts";
import { signedInState } from "./signed-in-state.ts";

// A first try still "running" after this is taken to be gone.
const RUNNING_MS = 60 * 1000;

type Replay = (ctx: Ctx, row: Row) => Promise<Response | null>;

// null: the first answer may no longer be given (the account is gone or waits for deletion), so the request runs as new.
const session = async (ctx: Ctx, row: Row): Promise<Awaited<ReturnType<typeof issue>> | null> => {
  const userId = String(row.user_id);
  const alive = await one(ctx.deps.query, "SELECT id FROM users WHERE id = $1 AND deletion_requested_at IS NULL", [userId]);
  return alive ? issue(ctx, userId) : null;
};

const REPLAYS = new Map<string, Replay>([
  ["/api/v1/auth/email/password-reset/confirm", async (ctx) => noContent(ctx.rid)],
  ["/api/v1/auth/email/verify", async (ctx, row) => {
    const body = await session(ctx, row);
    return body ? data(200, body, ctx.rid) : null;
  }],
  ["/api/v1/auth/email/signup/invite", async (ctx, row) => {
    const body = await session(ctx, row);
    return body ? data(200, body, ctx.rid) : null;
  }],
  ["/api/v1/auth/phone/verify", async (ctx, row) => {
    const body = await session(ctx, row);
    return body ? data(200, { ...body, created: row.created === true, ...await signedInState(ctx, String(row.user_id)) }, ctx.rid) : null;
  }],
  ["/api/v1/auth/email/signup/code", async (ctx, row) =>
    (row.signup_id ? data(200, { token: await issueEmailToken(ctx, "VERIFY", null, String(row.signup_id)) }, ctx.rid) : null)],
  // The phone number is not stored: the repeat has the same body as the first try.
  ["/api/v1/auth/email/signup/phone", async (ctx) => data(200, { phone: (await readObject(ctx.request)).phone }, ctx.rid)],
]);

const remove = async (ctx: Ctx, claim: Claim): Promise<void> => {
  await query(ctx.deps.query, "DELETE FROM sign_in_repeats WHERE path = $1 AND key = $2 AND created_at = $3 AND state = 'RUNNING'",
    [claim.path, claim.key, claim.at]);
};

const claimRow = async (ctx: Ctx, claim: Claim, bodyHash: string): Promise<boolean> => Boolean(await one(ctx.deps.query,
  "INSERT INTO sign_in_repeats (path, key, body_hash, state, created_at) VALUES ($1,$2,$3,'RUNNING',$4) ON CONFLICT (path, key) DO NOTHING RETURNING key",
  [claim.path, claim.key, bodyHash, claim.at]));

/**
 * The six sign-in calls that spend a code or a token honour Idempotency-Key, before any limit or attempt count.
 * Without the header, or with one that is no UUID, `run` is all that happens.
 */
export const repeatableSignIn = async (ctx: Ctx, path: string, run: (inner: Ctx) => Promise<Response>): Promise<Response> => {
  const replay = REPLAYS.get(path);
  const key = parseUuid(ctx.request.headers.get("idempotency-key") || "");
  const secret = ctx.env.AI_SHARED_SECRET?.trim();
  if (ctx.request.method !== "POST" || !replay || !key || !secret) {return run(ctx);}
  // The handlers read the body too, so this and the replay read copies of it.
  const text = await ctx.request.clone().text();
  // A key of its own, derived from the server secret: the body holds a password or a 6-digit code.
  const derived = await hmacSha256Hex(secret, new TextEncoder().encode("sign-in-repeat"));
  const bodyHash = await hmacSha256Hex(derived, new TextEncoder().encode(text));
  const claim: Claim = { path, key, at: ctx.now.toISOString() };
  await purgeSignInRepeats(ctx.deps.query, ctx.now);
  await query(ctx.deps.query, "DELETE FROM sign_in_repeats WHERE path = $1 AND key = $2 AND state = 'RUNNING' AND created_at <= $3",
    [path, key, new Date(ctx.now.getTime() - RUNNING_MS).toISOString()]);
  if (!(await claimRow(ctx, claim, bodyHash))) {
    const row = await one(ctx.deps.query,
      "SELECT body_hash, state, user_id, signup_id, created, created_at FROM sign_in_repeats WHERE path = $1 AND key = $2", [path, key]);
    if (!row || String(row.body_hash) !== bodyHash || row.state !== "DONE"
      || ctx.now.getTime() - Date.parse(String(row.created_at)) >= SIGN_IN_REPEAT_MS) {throw conflict();}
    const answer = await replay({ ...ctx, request: ctx.request.clone() }, row);
    if (answer) {return answer;}
    await query(ctx.deps.query, "DELETE FROM sign_in_repeats WHERE path = $1 AND key = $2", [path, key]);
    if (!(await claimRow(ctx, claim, bodyHash))) {throw conflict();}
  }
  let response: Response;
  try {
    response = await run({ ...ctx, repeat: claim });
  } catch (error) {
    await remove(ctx, claim);
    throw error;
  }
  // A refused try leaves nothing behind, so the person can try again.
  if (!response.ok) {await remove(ctx, claim);}
  return response;
};
