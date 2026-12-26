// Password reset links, invitations and repeated sign-ins with several people's rows side by side. Real routes on a
// migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type { CoreEnv, Deps } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import { hashPassword } from "../src/mail/password.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi, Reply } from "../test-support/live-api.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const ENV: CoreEnv = { APP_ENV: "production", AI_SHARED_SECRET: "test-secret" };
const PASSWORD = `pw-${randomUUID()}`;

let api: LiveApi;
before(async () => { if (URL_) {api = await liveApi(URL_, ENV);} });
after(async () => { await api?.pg.close(); });

const account = async (): Promise<{ id: string; email: string }> => {
  const id = randomUUID();
  const email = `${id}@links.example`;
  await api.run("INSERT INTO users (id, provider, provider_subject, display_name, email, email_verified_at, password_hash) VALUES ($1,'email',$2,'사람',$2,now(),$3)",
    [id, email, await hashPassword(PASSWORD)]);
  return { id, email };
};
const login = (email: string, password: string): Promise<Reply> => api.call("POST", "/auth/email/login", { body: { email, password } });

/** The token of the reset link this request mails. */
const resetLink = async (email: string): Promise<string> => {
  let token = "";
  const mailer: Deps["mailer"] = { send: async (mail) => { token = /token=([^\s"<&]+)/.exec(mail.text)?.[1] ?? ""; } };
  assert.equal((await api.call("POST", "/auth/email/password-reset", { body: { email }, deps: { mailer } })).status, 202);
  return token;
};
const peek = (token: string): Promise<Reply> => api.call("GET", `/auth/email/password-reset/${token}`);

test("a new reset link ends only this person's unused links, and a reset changes only their password", skip, async () => {
  const [mine, theirs] = [await account(), await account()];
  const kept = await resetLink(theirs.email);
  const old = await resetLink(mine.email);
  const fresh = await resetLink(mine.email);
  assert.equal((await peek(old)).status, 401);
  assert.equal((await peek(kept)).data.email, theirs.email);

  const password = `pw-${randomUUID()}`;
  assert.equal((await api.call("POST", "/auth/email/password-reset/confirm", { body: { token: fresh, password } })).status, 204);
  assert.equal((await login(mine.email, password)).status, 200);
  assert.equal((await login(theirs.email, PASSWORD)).status, 200);

  // A spent link stays as the record of its use.
  await resetLink(mine.email);
  const rows = await api.run("SELECT used_at IS NOT NULL AS used FROM email_tokens WHERE user_id = $1 ORDER BY used", [mine.id]);
  assert.deepEqual(rows.map((row) => row.used), [false, true]);
});

const INVITE = "/auth/email/signup/invite";

const invitation = async (): Promise<{ companyId: string; email: string; token: string }> => {
  const companyId = randomUUID();
  const boss = randomUUID();
  const token = randomUUID();
  const email = `${randomUUID()}@invited.example`;
  await api.run("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, '대표')", [boss]);
  await api.run("INSERT INTO companies (id, name, plan) VALUES ($1, '초대 회사', 'ULTRA')", [companyId]);
  await api.run("INSERT INTO company_invites (id, company_id, email, token_hash, inviter_user_id, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '7 days')",
    [randomUUID(), companyId, email, await sha256Hex(token), boss]);
  return { companyId, email, token };
};
const join = (token: string, deps?: Partial<Deps>): Promise<Reply> =>
  api.call("POST", INVITE, { body: { token, displayName: "초대", password: PASSWORD, agreeTerms: true, termsVersion: TERMS_VERSION }, deps });

const spoiled = [
  ["expired", "UPDATE company_invites SET expires_at = now() - interval '1 second' WHERE company_id = $1"],
  ["of a company that is being deleted", "UPDATE companies SET deletion_requested_at = now() WHERE id = $1"],
] as const;

for (const [name, spoil] of spoiled) {
  test(`an invitation ${name} makes no account, also when that happens during the request`, skip, async () => {
    const before_ = await invitation();
    await api.run(spoil, [before_.companyId]);
    assert.equal((await join(before_.token)).status, 404);

    // It passed the first look, so only the claim can refuse it.
    const during = await invitation();
    const res = await join(during.token, {
      query: async (text, params) => {
        const found = await api.pg.query(text, params);
        if (text.startsWith("SELECT i.email FROM company_invites")) {await api.run(spoil, [during.companyId]);}
        return found;
      },
    });
    assert.equal(res.status, 404);
    assert.deepEqual(await api.run("SELECT id FROM users WHERE email = ANY($1::text[])", [[before_.email, during.email]]), []);
  });
}

test("an expired or dead invitation says nothing about an account at its address", skip, async () => {
  for (const [, spoil] of spoiled) {
    const dead = await invitation();
    await api.run("INSERT INTO users (id, provider, provider_subject, display_name, email) VALUES ($1,'email',$2,'사람',$2)", [randomUUID(), dead.email]);
    await api.run(spoil, [dead.companyId]);
    assert.equal((await join(dead.token)).status, 404);
  }
});

test("an invitation to an address that has an account is refused before anything is written", skip, async () => {
  const invite = await invitation();
  await api.run("INSERT INTO users (id, provider, provider_subject, display_name, email) VALUES ($1::uuid,'google',$1::uuid::text,'사람',$2)", [randomUUID(), invite.email]);
  assert.equal((await join(invite.token)).code, "EMAIL_TAKEN");
  assert.equal((await api.run("SELECT id FROM users WHERE email = $1", [invite.email])).length, 1);
});

const CONFIRM = "/api/v1/auth/email/password-reset/confirm";

/** A repeatable request with a key of the test's choosing. */
const confirm = async (key: string, token: string, deps?: Partial<Deps>): Promise<number> => {
  const { handle } = await import("../src/handler.ts");
  const res = await handle(new Request("https://core.example" + CONFIRM, {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": key, "cf-connecting-ip": "10.9.9.9" },
    body: JSON.stringify({ token, password: PASSWORD }),
  }), ENV, { query: api.pg.query, transaction: api.pg.transaction, ...deps });
  return res.status;
};
const claim = async (key: string) => (await api.run("SELECT state, created_at FROM sign_in_repeats WHERE path = $1 AND key = $2", [CONFIRM, key]))[0];

test("a repeat is answered for ten minutes, and not after them", skip, async () => {
  const person = await account();
  const key = randomUUID();
  const token = await resetLink(person.email);
  const start = Date.now();
  const at = (seconds: number): Partial<Deps> => ({ now: () => new Date(start + seconds * 1000) });
  assert.equal(await confirm(key, token, at(0)), 204);
  assert.equal(await confirm(key, token, at(599)), 204);
  // The purge of this very request removes the row too; without it the age is still refused.
  const keep: Partial<Deps> = { query: async (text, params) => (text === "DELETE FROM sign_in_repeats WHERE created_at <= $1" ? { rows: [], rowCount: 0 } : api.pg.query(text, params)) };
  assert.equal(await confirm(key, token, { ...at(600), ...keep }), 409);
});

test("a try whose claim was taken over writes nothing and leaves the newer claim", skip, async () => {
  for (const takenOver of ["by a newer try", "and finished"]) {
    const person = await account();
    const key = randomUUID();
    const token = await resetLink(person.email);
    const change = takenOver === "and finished"
      ? "UPDATE sign_in_repeats SET state = 'DONE' WHERE path = $1 AND key = $2"
      : "UPDATE sign_in_repeats SET created_at = created_at + interval '1 second' WHERE path = $1 AND key = $2";
    // The other request arrives after this one claimed the key and before it marks it done.
    const status = await confirm(key, token, {
      query: async (text, params) => {
        const found = await api.pg.query(text, params);
        if (text.startsWith("SELECT id, user_id, expires_at, used_at FROM email_tokens")) {await api.run(change, [CONFIRM, key]);}
        return found;
      },
    });
    assert.equal(status, 409, takenOver);
    assert.equal((await peek(token)).status, 200, `${takenOver}: the link is not spent`);
    assert.ok(await claim(key), `${takenOver}: the other request keeps its row`);
  }
});

test("a try that is refused leaves no claim, and a running claim of another key stays", skip, async () => {
  const key = randomUUID();
  assert.equal(await confirm(key, "no-such-link"), 401);
  assert.equal(await claim(key), undefined);

  const running = randomUUID();
  await api.run("INSERT INTO sign_in_repeats (path, key, body_hash, state, created_at) VALUES ($1,$2,'x','DONE', now() - interval '2 minutes')", [CONFIRM, running]);
  assert.equal(await confirm(running, "no-such-link"), 409);
  assert.equal((await claim(running)).state, "DONE");
});
