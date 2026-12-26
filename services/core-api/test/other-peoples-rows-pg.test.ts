// What one person does leaves the rows of every other person as they were. Real routes on a migrated Postgres
// (BILLING_PG_URL): whole tables are read before and after, without the one who acts.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { ensureMonthlyGrant } from "../src/billing/credits.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi } from "../test-support/live-api.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const ENV: CoreEnv = { APP_ENV: "production", AI_SHARED_SECRET: "test-secret", PAYMENTS_ENABLED: "1", IAP_PRODUCT_PRO: "play.pro", IAP_PRODUCT_ULTRA: "play.ultra" };

let api: LiveApi | undefined;
before(async () => { if (URL_) {api = await liveApi(URL_, ENV);} });
after(async () => { await api?.pg.close(); });

const run = (sql: string, params: Array<unknown> = []) => api!.run(sql, params);
const phoneNumber = (): string => `+8210${randomInt(10_000_000, 99_999_999)}`;

type Fields = { provider?: string; subject?: string; phone?: string; employer?: boolean };
const person = async ({ provider = "test", subject, phone, employer = false }: Fields = {}): Promise<string> => {
  const id = randomUUID();
  await run("INSERT INTO users (id, provider, provider_subject, display_name, phone, is_employer, email) VALUES ($1,$2,$3,'p',$4,$5,$6)",
    [id, provider, subject ?? id, phone ?? null, employer, `${id}@rows.example`]);
  await run("INSERT INTO user_consents (user_id, reference_data, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1, true, '1.4', now(), now(), now())", [id]);
  return id;
};
const identity = (userId: string, provider: string, subject: string) =>
  run("INSERT INTO user_identities (user_id, provider, provider_subject) VALUES ($1,$2,$3)", [userId, provider, subject]);

const company = async (admin: string): Promise<string> => {
  const id = randomUUID();
  await run("INSERT INTO companies (id, name) VALUES ($1,'c')", [id]);
  await run("INSERT INTO company_members (company_id, user_id, role) VALUES ($1,$2,'ADMIN')", [id, admin]);
  return id;
};

/** Every table the deletion of an account touches: its name and whose row one is. */
const DELETION_TABLES: ReadonlyArray<readonly [string, string]> = [
  ["users", "id"], ["companies", "id"], ...["company_members", "refresh_tokens", "access_tokens", "user_devices", "vault_secrets", "site_sessions",
    "site_logins", "code_api_keys", "vault_keys", "google_integrations", "google_drive_connections", "notion_connections", "github_user_tokens",
    "github_installations", "connection_consents", "google_messages", "calendar_events", "google_calendar_channels", "calendar_changes",
    "google_drive_files", "notion_page_selections", "integration_codes", "oauth_states", "oauth_revocations", "sources", "ai_jobs"].map((table) => [table, "user_id"] as const),
];
const MOVE_TABLES: ReadonlyArray<readonly [string, string]> = [["users", "id"], ...["user_identities", "documents", "document_versions", "sources",
  "contact_email_codes", "refresh_tokens", "access_tokens"].map((table) => [table, "user_id"] as const)];
const STORE_TABLES: ReadonlyArray<readonly [string, string]> = [["users", "id"], ["iap_subscriptions", "user_id"], ["billing_ledger", "user_id"]];

/** All columns of all rows of these tables, leaving out the rows of the ones who act. */
const others = async (tables: ReadonlyArray<readonly [string, string]>, acting: Array<string>) => {
  const seen: { [table: string]: Array<unknown> } = {};
  for (const [table, owner] of tables) {
    seen[table] = (await run(`SELECT to_jsonb(t) AS r FROM ${table} t WHERE t.${owner} IS NULL OR NOT (t.${owner} = ANY($1::uuid[])) ORDER BY 1`, [acting])).map((row) => row.r);
  }
  return seen;
};

/** One row of every kind a person can leave behind. */
const belongings = async (user: string): Promise<void> => {
  const tag = randomUUID();
  const rows: Array<string> = [
    "INSERT INTO user_devices (user_id, token, platform, app) VALUES ($1, $2, 'ios', 'push')",
    "INSERT INTO vault_secrets (id, user_id, kind, label, mode, ciphertext, nonce) VALUES ($2::uuid, $1, 'secret', 'l', 'persistent', 'c', 'n')",
    "INSERT INTO site_sessions (user_id, domain, ciphertext, nonce) VALUES ($1, $2, 'c', 'n')",
    "INSERT INTO site_logins (user_id, domain, name, method) VALUES ($1, $2, 'n', 'password')",
    "INSERT INTO code_api_keys (user_id, company, ciphertext, nonce, last4, saved_at) VALUES ($1, 'OPENAI', 'c', 'n', $2, now())",
    "INSERT INTO vault_keys (user_id, wrapped_key, nonce) VALUES ($1, 'k', $2::text::bytea)",
    "INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce, calendar_name) VALUES ($1, 'a', 'n', $2)",
    "INSERT INTO google_drive_connections (user_id, access_ciphertext, access_nonce) VALUES ($1, 'a', $2::text::bytea)",
    "INSERT INTO notion_connections (user_id, workspace_id, access_ciphertext, access_nonce) VALUES ($1, $2, 'a', 'n')",
    "INSERT INTO github_user_tokens (user_id, github_login, access_ciphertext, access_nonce) VALUES ($1, $2, 'a', 'n')",
    `INSERT INTO github_installations (user_id, installation_id, account_login) VALUES ($1, ${randomInt(1, 2_000_000_000)}, $2)`,
    "INSERT INTO connection_consents (id, user_id, service, version, language, agreed_at) VALUES ($2::uuid, $1, 'drive', '1', 'ko', now())",
    "INSERT INTO google_messages (id, user_id, external_id) VALUES ($2::uuid, $1, 'm')",
    "INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at, source) VALUES ($2::uuid, $1, 'OTHER', 't', now(), now(), 'GOOGLE')",
    "INSERT INTO google_calendar_channels (channel_id, user_id, token_hash) VALUES ($2, $1, 'h')",
    "INSERT INTO calendar_changes (id, user_id, channel_id, received_at) VALUES ($2::uuid, $1, 'c', now())",
    "INSERT INTO google_drive_files (user_id, file_id, status, picked_at) VALUES ($1, $2, 'READY', now())",
    "INSERT INTO notion_page_selections (user_id, page_id) VALUES ($1, $2)",
    "INSERT INTO integration_codes (code, user_id, code_challenge, payload, expires_at) VALUES ($2, $1, 'c', '{}', now())",
    "INSERT INTO oauth_states (state, user_id, provider, code_challenge, redirect_uri, expires_at) VALUES ($2, $1, 'google', 'c', 'u', now())",
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, origin) VALUES ($2::uuid, $1, 'f', 'text/plain', 1, 's', 'p', 'GOOGLE_DRIVE')",
    "INSERT INTO ai_jobs (id, type, queue, user_id, max_attempts, payload) VALUES ($2::uuid, 'chat', 'q', $1, 1, '{}')",
  ];
  for (const sql of rows) {await run(sql, [user, sql.includes("$2::uuid") ? randomUUID() : tag]);}
};

test("deleting an account takes only the rows of that account", SKIP, async () => {
  const [a, b, c] = [await person({ employer: true }), await person({ employer: true }), await person()];
  const own = await company(a);
  await company(b);
  for (const user of [a, b, c]) {await belongings(user);}
  // A job of someone else in a conversation of the company that leaves with its only admin.
  const conversation = randomUUID();
  await run("INSERT INTO conversations (id, user_id, company_id) VALUES ($1,$2,$3)", [conversation, c, own]);
  await run("INSERT INTO ai_jobs (id, type, queue, user_id, max_attempts, payload, conversation_id) VALUES ($1, 'employer_ai', 'q', $2, 1, '{}', $3)", [randomUUID(), c, conversation]);
  const acting = await api!.session(a);
  const kept = await api!.session(b);
  await api!.session(c);
  const before_ = await others(DELETION_TABLES, [a, own]);
  assert.equal((await api!.call("DELETE", "/me", { token: acting.access })).status, 204);
  assert.deepEqual(await others(DELETION_TABLES, [a, own]), before_);
  assert.equal((await api!.call("GET", "/me/notifications/unread", { token: kept.access })).status, 200);
});

test("a logout, and a used refresh token sent again, end sessions of that person only", SKIP, async () => {
  const [a, b, c] = [await person(), await person(), await person()];
  for (const user of [a, b, c]) {await belongings(user);}
  const kept = await api!.session(b);
  await api!.session(c);
  const tables = DELETION_TABLES.filter(([table]) => ["refresh_tokens", "access_tokens", "user_devices"].includes(table));
  const before_ = await others(tables, [a]);

  const first = await api!.session(a);
  assert.equal((await api!.call("POST", "/auth/logout", { body: { refreshToken: first.refresh } })).status, 204);
  assert.deepEqual(await others(tables, [a]), before_);

  const second = await api!.session(a);
  await run("UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'reuse' WHERE id = $1", [second.refreshId]);
  const again = await api!.call("POST", "/auth/refresh", { body: { refreshToken: second.refresh } });
  assert.deepEqual([again.status, again.code], [401, "SESSION_REPLACED"]);
  assert.deepEqual(await others(tables, [a]), before_);
  assert.equal((await api!.call("GET", "/me/notifications/unread", { token: kept.access })).status, 200);
});

/** A live document with its latest version, and a file. */
const paper = async (user: string, title: string, status = "DRAFT"): Promise<void> => {
  const document = randomUUID();
  const version = randomUUID();
  await run("INSERT INTO documents (id, user_id, title, kind, template, status, latest_version_id) VALUES ($1,$2,$3,'RESUME','t',$4,$5)", [document, user, title, status, version]);
  await run("INSERT INTO document_versions (id, user_id, document_id, number, content) VALUES ($1,$2,$3,1,'{}')", [version, user, document]);
  await run("INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path) VALUES ($1,$2,$3,'text/plain',1,'s','p')", [randomUUID(), user, title]);
};
const titles = async (user: string) => ({
  documents: (await run("SELECT title FROM documents WHERE user_id = $1 ORDER BY title", [user])).map((row) => row.title),
  files: (await run("SELECT file_name FROM sources WHERE user_id = $1 ORDER BY file_name", [user])).map((row) => row.file_name),
});

const verifyPhone = async (token: string, phone: string, move = false) => {
  let code = "";
  const deps: Partial<Deps> = { sms: { send: async (_to, sent) => { code = sent; } } };
  assert.equal((await api!.call("POST", "/auth/phone/send", { body: { phone }, deps })).status, 202);
  return api!.call("POST", "/me/contact/phone", { token, body: { phone, code, moveDocuments: move }, deps });
};

test("moving an account by its phone copies the live documents of that account only", SKIP, async () => {
  const phone = phoneNumber();
  const a = await person();
  const b = await person({ provider: "phone", subject: phone, phone });
  await identity(b, "phone", phone);
  const c = await person();
  await paper(b, "b-live");
  await paper(b, "b-archived", "ARCHIVED");
  await paper(c, "c-live");
  await api!.session(b);
  await api!.session(c);
  const acting = await api!.session(a);
  const before_ = await others(MOVE_TABLES, [a, b]);
  const moved = await verifyPhone(acting.access, phone, true);
  assert.equal(moved.status, 200, moved.code);
  assert.deepEqual(await others(MOVE_TABLES, [a, b]), before_);
  assert.deepEqual(await titles(a), { documents: ["b-live"], files: ["b-archived", "b-live"] });
});

test("a phone login that a third account holds stays with it, and the move is refused", SKIP, async () => {
  const phone = phoneNumber();
  const a = await person();
  await person({ phone });
  const c = await person();
  await identity(c, "phone", phone);
  const acting = await api!.session(a);
  const before_ = await others(MOVE_TABLES, [a]);
  const refused = await verifyPhone(acting.access, phone, true);
  assert.deepEqual([refused.status, refused.code], [409, "PHONE_TAKEN"]);
  assert.deepEqual(await others(MOVE_TABLES, [a]), before_);
});

/** Two more people who log in by phone and by another way, to be left alone. */
const bystanders = async (): Promise<void> => {
  for (const provider of ["google", "apple"]) {
    const phone = phoneNumber();
    const user = await person({ provider: "phone", subject: phone, phone });
    await identity(user, "phone", phone);
    await identity(user, provider, randomUUID());
  }
};

test("changing a phone and removing it leave the phone logins of others", SKIP, async () => {
  await bystanders();
  const old = phoneNumber();
  const a = await person({ provider: "email", phone: old });
  await identity(a, "phone", old);
  await identity(a, "google", randomUUID());
  const acting = await api!.session(a);
  const before_ = await others(MOVE_TABLES, [a]);
  const next = phoneNumber();
  assert.equal((await verifyPhone(acting.access, next)).status, 200);
  assert.deepEqual(await others(MOVE_TABLES, [a]), before_);
  assert.deepEqual((await run("SELECT provider_subject FROM user_identities WHERE user_id = $1 AND provider = 'phone'", [a])).map((row) => row.provider_subject), [next]);
  assert.equal((await api!.call("DELETE", "/me/contact/phone", { token: acting.access })).status, 200);
  assert.deepEqual(await others(MOVE_TABLES, [a]), before_);
});

test("an account made by phone never takes the login of another person in its place", SKIP, async () => {
  const phone = phoneNumber();
  const a = await person({ provider: "phone", subject: phone, phone });
  await identity(a, "phone", phone);
  const c = await person({ provider: "email" });
  await identity(c, "google", randomUUID());
  const acting = await api!.session(a);
  const before_ = await others(MOVE_TABLES, []);
  const refused = await api!.call("DELETE", "/me/contact/phone", { token: acting.access });
  assert.deepEqual([refused.status, refused.code], [409, "PHONE_IS_LOGIN"]);
  assert.deepEqual((await others(MOVE_TABLES, [a])).user_identities, before_.user_identities?.filter((row) => JSON.stringify(row).includes(a) === false));
  assert.equal((await run("SELECT provider FROM users WHERE id = $1", [a]))[0]?.provider, "phone");
});

test("removing the contact email keeps the codes of others", SKIP, async () => {
  const [a, b, c] = [await person(), await person(), await person()];
  for (const user of [a, b, c]) {
    for (const age of ["1 day", "1 second"]) {
      await run(`INSERT INTO contact_email_codes (id, user_id, email, code_hash, expires_at, sent_at, purpose) VALUES ($1,$2,'e@rows.example','h', now() + interval '1 hour', now() - interval '${age}', 'CONTACT')`, [randomUUID(), user]);
    }
  }
  const acting = await api!.session(a);
  const before_ = await others(MOVE_TABLES, [a]);
  assert.equal((await api!.call("DELETE", "/me/contact/email", { token: acting.access })).status, 200);
  assert.deepEqual(await others(MOVE_TABLES, [a]), before_);
});

const purchase = async (user: string, status: string, expires: string): Promise<string> => {
  const token = randomUUID();
  await run(`INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, expires_at, status) VALUES ($1,$2,'GOOGLE_PLAY',$3,'play.pro', now() + interval '${expires}', $4)`,
    [randomUUID(), user, token, status]);
  return token;
};
const statusOf = async (token: string) => (await run("SELECT status FROM iap_subscriptions WHERE original_transaction_id = $1", [token]))[0]?.status;

test("retiring a lapsed store subscription leaves other accounts and finished rows", SKIP, async () => {
  const [a, b, c] = [await person(), await person(), await person()];
  const lapsed = await purchase(a, "ACTIVE", "-90 days");
  const finished = [await purchase(a, "REFUNDED", "-90 days"), await purchase(a, "CONSUMED", "-90 days")];
  await purchase(b, "ACTIVE", "30 days");
  await purchase(c, "ACTIVE", "-90 days");
  await run("UPDATE users SET plan = 'PRO', subscription_status = 'ACTIVE' WHERE id = ANY($1::uuid[])", [[a, b, c]]);
  const before_ = await others(STORE_TABLES, [a]);
  await ensureMonthlyGrant(api!.pg.query, { audience: "PERSONAL", plan: "PRO", ownerId: a, now: new Date() });
  assert.deepEqual(await others(STORE_TABLES, [a]), before_);
  assert.deepEqual([await statusOf(lapsed), await statusOf(finished[0]), await statusOf(finished[1])], ["CANCELED", "REFUNDED", "CONSUMED"]);
});

/** A verified Google Play purchase that says it replaces `linked`. */
const replace = async (token: string, linked: string) => api!.call("POST", "/billing/iap/verify", {
  token,
  body: { platform: "GOOGLE_PLAY", productId: "play.ultra", purchaseToken: randomUUID() },
  deps: {
    stores: {
      verifyApple: async () => { throw new Error("apple"); },
      verifyGoogle: async (purchaseToken) => ({
        productId: "play.ultra", originalTransactionId: purchaseToken, consumable: false,
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), linkedPurchaseToken: linked,
      }),
      googleLinkedToken: async () => undefined,
      decodeAppleNotification: async () => { throw new Error("apple"); },
      decodeGoogleNotification: async () => { throw new Error("google"); },
    },
  },
});

test("a purchase that replaces another never rewrites a finished row or the row of another account", SKIP, async () => {
  const [a, b] = [await person(), await person()];
  const acting = await api!.session(a);
  for (const status of ["REFUNDED", "CONSUMED"]) {
    const finished = await purchase(a, status, "30 days");
    assert.equal((await replace(acting.access, finished)).status, 200);
    assert.equal(await statusOf(finished), status);
  }
  const theirs = await purchase(b, "ACTIVE", "30 days");
  const before_ = await others(STORE_TABLES, [a]);
  const refused = await replace(acting.access, theirs);
  assert.deepEqual([refused.status, refused.code], [409, "CONFLICT"]);
  assert.deepEqual(await others(STORE_TABLES, [a]), before_);
});
