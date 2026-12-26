// Two sign-in requests of one person, in every order. Real routes on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import { hashPassword } from "../src/mail/password.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { everyOrder } from "../test-support/orders.ts";
import type { Side } from "../test-support/orders.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const ENV: CoreEnv = { APP_ENV: "production", AI_SHARED_SECRET: "test-secret" };

let pg: LivePg | undefined;
const emails: Array<string> = [];
const phones: Array<string> = [];
before(async () => { if (URL_) {pg = await livePg(URL_, 20);} });
after(async () => {
  if (!pg) {return;}
  await pg.query("DELETE FROM users WHERE lower(email) = ANY($1::text[]) OR phone = ANY($2::text[]) OR lower(provider_subject || '@sign.test') = ANY($1::text[])", [emails, phones]);
  await pg.close();
});

type Answer = { status: number; code?: string; data?: { accessToken?: string; refreshToken?: string; user?: { id: string } } };
type Extra = Partial<Deps>;
const call = async (path: string, body: Record<string, string> | undefined, extra: Extra = {}, { token, method = "POST" }: { token?: string; method?: string } = {}): Promise<Answer> => {
  resetLimits();
  const headers = new Headers({
    "content-type": "application/json", "cf-connecting-ip": `10.${randomInt(250)}.${randomInt(250)}.${randomInt(250)}`,
  });
  if (token) {headers.set("authorization", `Bearer ${token}`);}
  const res = await handle(new Request(`https://core.example/api/v1/${path}`, { method, headers, body: body && JSON.stringify(body) }), ENV,
    { query: pg!.query, transaction: pg!.transaction, now: () => new Date(), ...extra });
  const text = await res.text();
  const json: { data?: Answer["data"]; error?: { code: string } } = text ? JSON.parse(text) : {};
  return { status: res.status, data: json.data, code: json.error?.code };
};
const said = (answer: Answer): string => [answer.status, answer.code].filter(Boolean).join(" ");
const me = async (token: string): Promise<number> => (await call("me/notifications/unread", undefined, {}, { token, method: "GET" })).status;
const refresh = (token: string, extra?: Extra) => call("auth/refresh", { refreshToken: token }, extra);

const rows = async (sql: string, params: Array<unknown>) => (await pg!.query(sql, params)).rows;
/** Sessions of the person that still work: a refresh token or an access token nothing ended. */
const live = async (userId: string): Promise<[number, number]> => {
  const [row] = await rows(
    "SELECT (SELECT count(*)::int FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS refresh, (SELECT count(*)::int FROM access_tokens WHERE user_id = $1 AND expires_at > now()) AS access",
    [userId]);
  return [Number(row.refresh), Number(row.access)];
};

const account = async (password: string) => {
  const id = randomUUID();
  const email = `order-${id}@sign.test`;
  emails.push(email);
  await pg!.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, email, email_verified_at, password_hash) VALUES ($1::uuid, 'email', $2::text, 'sign-in order', $2::text, now(), $3)",
    [id, email, await hashPassword(password)]);
  await pg!.query("INSERT INTO user_consents (user_id, reference_data, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1, false, $2, now(), now(), now())", [id, TERMS_VERSION]);
  return { id, email };
};
const OLD = "old horse battery 1";
const NEW = "new horse battery 2";
const login = (email: string, password: string, extra?: Extra) => call("auth/email/login", { email, password }, extra);
const resetToken = async (userId: string): Promise<string> => {
  const token = randomUUID();
  await pg!.query("INSERT INTO email_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1, $2, 'RESET', $3, now() + interval '1 hour')",
    [randomUUID(), userId, await sha256Hex(token)]);
  return token;
};
const confirm = (token: string, extra?: Extra) => call("auth/email/password-reset/confirm", { token, password: NEW }, extra);

const exchangeCode = async (subject: string, provider = "google", mailed = true): Promise<{ code: string; codeVerifier: string }> => {
  const code = randomUUID();
  const codeVerifier = `verifier-${randomUUID()}-${randomUUID()}`;
  const email = `${subject}@sign.test`;
  emails.push(email);
  await pg!.query(
    "INSERT INTO exchange_codes (code, code_challenge, expires_at, provider, provider_subject, email, email_verified, display_name, account_type) VALUES ($1, $2, now() + interval '5 minutes', $5, $3, $4, $6::boolean, 'n', 'PERSONAL')",
    [code, createHash("sha256").update(codeVerifier).digest("base64url"), subject, mailed ? email : null, provider, mailed]);
  return { code, codeVerifier };
};

/** Runs every order with `held` stopping at each of its statements, and gathers what `check` finds wrong. */
const orders = async <C>(
  note: (line: string) => void, name: string, prepare: () => Promise<C>,
  held: (made: C, on: Side) => Promise<Answer>, free: (made: C, on: Side) => Promise<Answer>,
  check: (made: C, held: Answer, free: Answer, at: number) => Promise<Array<string>>,
): Promise<Array<string>> => {
  const wrong: Array<string> = [];
  const found = await everyOrder(pg!, prepare, held, free);
  assert.ok(found.length > 1, name);
  for (const { at, statement, held: first, free: second, waited, errors, made } of found) {
    const line = `${name} before ${at} "${statement}": held ${said(first)}, other ${said(second)}${waited ? " (waited)" : ""}`;
    note(line);
    const faults = await check(made, first, second, at);
    if (first.status >= 500 || second.status >= 500) {faults.push(`server error ${errors.join(" | ")}`);}
    wrong.push(...faults.map((fault) => `${line}: ${fault}`));
  }
  return wrong;
};

const allowed = (answers: Array<Answer>, list: Array<string>): Array<string> =>
  answers.flatMap((answer) => (list.includes(said(answer)) ? [] : [`answer ${said(answer)}`]));

const exchange = (made: { code: string; codeVerifier: string }, on: Side) => call("auth/exchange", made, on.deps);
const refreshKept = (made: { token: string }, on: Side) => refresh(made.token, on.deps);
const confirmKept = (made: { token: string }, on: Side) => confirm(made.token, on.deps);
const accountToReset = async () => {
  const made = await account(OLD);
  return { ...made, token: await resetToken(made.id) };
};
const accountToRefresh = async () => {
  const made = await account(OLD);
  return { ...made, token: (await login(made.email, OLD)).data!.refreshToken! };
};

test("one exchange code used twice: one session", SKIP, async (t) => {
  assert.deepEqual(await orders((line) => t.diagnostic(line), "exchange", () => exchangeCode(randomUUID()), exchange, exchange, async (_made, a, b) => {
    const faults = allowed([a, b], ["200", "401 UNAUTHENTICATED"]);
    if ([a, b].filter((answer) => answer.status === 200).length !== 1) {faults.push("not one session");}
    return faults;
  }), []);
});

type TwoCodes = { subject: string; codes: Array<{ code: string; codeVerifier: string }> };
const twoCodes = (provider: string, mailed: boolean) => async (): Promise<TwoCodes> => {
  const subject = randomUUID();
  return { subject, codes: [await exchangeCode(subject, provider, mailed), await exchangeCode(subject, provider, mailed)] };
};
const exchangeNth = (which: number) => (made: TwoCodes, on: Side) => call("auth/exchange", made.codes[which], on.deps);

for (const [provider, mailed] of [["google", true], ["apple", false]] as const) {
  test(`two codes of one new person, ${provider}: one account, both signed in to it`, SKIP, async (t) => {
    assert.deepEqual(await orders((line) => t.diagnostic(line), "two codes", twoCodes(provider, mailed), exchangeNth(0), exchangeNth(1), async (made: TwoCodes, a, b) => {
    const faults = allowed([a, b], ["200"]);
    const accounts = await rows("SELECT id FROM users WHERE provider_subject = $1", [made.subject]);
    if (accounts.length !== 1) {faults.push(`${accounts.length} accounts`);}
    if (a.data?.user?.id !== b.data?.user?.id) {faults.push("two different accounts signed in");}
    return faults;
  }), []);
});
}

test("one refresh token used twice: at most one session stays", SKIP, async (t) => {
  assert.deepEqual(await orders((line) => t.diagnostic(line), "refresh", accountToRefresh, refreshKept, refreshKept, async (made, a, b) => {
    const faults = allowed([a, b], ["200", "401 SESSION_REPLACED"]);
    const [refreshes, accesses] = await live(made.id);
    t.diagnostic(`  sessions left: ${refreshes} refresh, ${accesses} access`);
    if ([a, b].filter((answer) => answer.status === 200).length !== 1) {faults.push("not one answer with a session");}
    if (refreshes > 1 || accesses > 1) {faults.push(`${refreshes} refresh and ${accesses} access tokens live`);}
    return faults;
  }), []);
});

test("a reset confirmed twice: one confirmation", SKIP, async (t) => {
  assert.deepEqual(await orders((line) => t.diagnostic(line), "reset twice", accountToReset, confirmKept, confirmKept, async (made, a, b) => {
    const faults = allowed([a, b], ["204", "401 UNAUTHENTICATED"]);
    if ([a, b].filter((answer) => answer.status === 204).length !== 1) {faults.push("not one confirmation");}
    if ((await login(made.email, NEW)).status !== 200) {faults.push("new password does not sign in");}
    return faults;
  }), []);
});

/** After both ended: the old password is refused, and no session from before the reset works. */
const afterReset = async (made: { id: string; email: string }, sessions: Array<Answer>): Promise<Array<string>> => {
  const faults: Array<string> = [];
  for (const session of sessions) {
    if (session.data?.accessToken && await me(session.data.accessToken) === 200) {faults.push("an access token signed in with the old password works");}
    if (session.data?.refreshToken && (await refresh(session.data.refreshToken)).status === 200) {faults.push("a refresh token signed in with the old password works");}
  }
  if ((await login(made.email, OLD)).status === 200) {faults.push("old password signs in");}
  return faults;
};

for (const [name, before_, other] of [
  ["a sign-in with the old password", async () => undefined, (made: { email: string }, on: Side) => login(made.email, OLD, on.deps)],
  ["a refresh", async (email: string) => (await login(email, OLD)).data!.refreshToken!, (made: { kept?: string }, on: Side) => refresh(made.kept!, on.deps)],
] as const) {
  for (const heldReset of [false, true]) {
    test(`a password reset beside ${name}, ${heldReset ? "the reset" : "the other"} held: nothing of before stays`, SKIP, async (t) => {
      type Made = { id: string; email: string; token: string; kept?: string };
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- reads the loop's case
      const prepare = async (): Promise<Made> => {
        const made = await account(OLD);
        return { ...made, kept: await before_(made.email), token: await resetToken(made.id) };
      };
      const reset = (made: Made, on: Side) => confirm(made.token, on.deps);
      const side = (made: Made, on: Side) => other(made, on);
      assert.deepEqual(await orders((line) => t.diagnostic(line), name, prepare, heldReset ? reset : side, heldReset ? side : reset,
        async (made, first, second) => {
          const [done, session] = heldReset ? [first, second] : [second, first];
          return [...allowed([done], ["204"]), ...allowed([session], ["200", "401 INVALID_CREDENTIALS", "401 SESSION_REPLACED", "401 REFRESH_REVOKED"]),
            ...await afterReset(made, [session])];
        }), []);
    });
  }
}

const sms = { send: async () => {} };
const verifyCode = (made: { phone: string }, on: Side) => call("auth/phone/verify", { phone: made.phone, code: "123456" }, on.deps);
const sendCode = (made: { phone: string }, on: Side) => call("auth/phone/send", { phone: made.phone }, { ...on.deps, sms });
const phoneWithCode = async () => {
  const phone = `+8210${randomInt(10_000_000, 99_999_999)}`;
  phones.push(phone);
  const id = randomUUID();
  await pg!.query("INSERT INTO phone_codes (id, phone, code_hash, expires_at, attempts, sent_at) VALUES ($1, $2, $3, now() + interval '3 minutes', 0, now() - interval '10 minutes')",
    [id, phone, await sha256Hex(`${id}:123456`)]);
  return { phone };
};

for (const heldVerify of [false, true]) {
  test(`a phone code checked beside a new code being sent, ${heldVerify ? "the check" : "the send"} held: at most one account, no old code left`, SKIP, async (t) => {
    assert.deepEqual(await orders((line) => t.diagnostic(line), "phone", phoneWithCode, heldVerify ? verifyCode : sendCode, heldVerify ? sendCode : verifyCode,
      async (made, first, second, at) => {
        const [checked, sent] = heldVerify ? [first, second] : [second, first];
        const faults = [...allowed([checked], ["200", "400 PHONE_CODE_INVALID"]), ...allowed([sent], ["202"])];
        const accounts = await rows("SELECT id FROM users WHERE phone = $1", [made.phone]);
        if (accounts.length !== (checked.status === 200 ? 1 : 0)) {faults.push(`${accounts.length} accounts`);}
        const open = await rows("SELECT attempts FROM phone_codes WHERE phone = $1 AND consumed_at IS NULL", [made.phone]);
        // A check that began after the send is a wrong code for the new one; one the send overtook takes no try from it.
        const overtaken = heldVerify && at >= 2;
        if (open.length !== 1 || Number(open[0].attempts) > (overtaken ? 0 : 1)) {faults.push(`open codes ${JSON.stringify(open)}`);}
        return faults;
      }), []);
  });
}

const forget = (token: string, extra?: Extra) => call("me", undefined, extra, { token, method: "DELETE" });

// What the purge does to an account whose deletion nobody cancelled.
const purge = async (made: { id: string }): Promise<Answer> => {
  await pg!.query("DELETE FROM users WHERE id = $1 AND deletion_requested_at < now() - interval '30 days'", [made.id]);
  return { status: 204 };
};
const signInDeleted = (made: { email: string }, on: Side) => login(made.email, OLD, on.deps);
const markedAccount = async () => {
  const made = await account(OLD);
  await pg!.query("UPDATE users SET deletion_requested_at = now() - interval '31 days' WHERE id = $1", [made.id]);
  return made;
};

test("a sign-in beside the purge of its account: signed in to a kept account, or 401", SKIP, async (t) => {
  assert.deepEqual(await orders((line) => t.diagnostic(line), "purge", markedAccount, signInDeleted, purge,
    async (made, signed) => {
      const faults = allowed([signed], ["200", "401 INVALID_CREDENTIALS", "401 UNAUTHENTICATED"]);
      const left = (await rows("SELECT id FROM users WHERE id = $1", [made.id])).length;
      if (left !== (signed.status === 200 ? 1 : 0)) {faults.push(`${said(signed)} with ${left} account rows`);}
      return faults;
    }), []);
});

for (const [name, other] of [
  ["a sign-in", (made: { email: string }, on: Side) => login(made.email, OLD, on.deps)],
  ["a refresh", (made: { kept: string }, on: Side) => refresh(made.kept, on.deps)],
] as const) {
  for (const heldDeletion of [false, true]) {
    test(`an account deletion beside ${name}, ${heldDeletion ? "the deletion" : "the other"} held: a marked account has no session`, SKIP, async (t) => {
      type Made = { id: string; email: string; kept: string; token: string };
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- beside the loop's other steps
      const prepare = async (): Promise<Made> => {
        const made = await account(OLD);
        const first = (await login(made.email, OLD)).data!;
        return { ...made, kept: (await login(made.email, OLD)).data!.refreshToken!, token: first.accessToken! };
      };
      const deletion = (made: Made, on: Side) => forget(made.token, on.deps);
      const side = (made: Made, on: Side) => other(made, on);
      assert.deepEqual(await orders((line) => t.diagnostic(line), name, prepare, heldDeletion ? deletion : side, heldDeletion ? side : deletion,
        async (made, first, second) => {
          const [deleted, session] = heldDeletion ? [first, second] : [second, first];
          const faults = [...allowed([deleted], ["204", "200", "401 UNAUTHENTICATED", "401 TOKEN_EXPIRED"]),
            ...allowed([session], ["200", "401 UNAUTHENTICATED", "401 INVALID_CREDENTIALS", "401 SESSION_REPLACED", "401 REFRESH_REVOKED"])];
          const [row] = await rows("SELECT deletion_requested_at FROM users WHERE id = $1", [made.id]);
          const [refreshes, accesses] = await live(made.id);
          if (row.deletion_requested_at !== null && refreshes + accesses > 0) {faults.push(`marked with ${refreshes} refresh and ${accesses} access tokens live`);}
          return faults;
        }), []);
    });
  }
}
