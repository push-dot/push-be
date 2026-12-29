// Terms version changes on a real Postgres (BILLING_PG_URL, a migrated schema; CI test-db sets it).
// A mock cannot apply user_consents_terms_chk or the history insert.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";
import { livePg } from './parity/pg.ts';
import type { LivePg } from './parity/pg.ts';

const URL_ = process.env.BILLING_PG_URL;
const env: CoreEnv = { APP_ENV: "production" };
type ConsentBody = { data: { terms: { version: string | null; age14At: string | null; marketing: boolean; marketingAt: string | null } } };

const parseAs = <T>(text: string): T => {
  const parsed: T = JSON.parse(text);
  return parsed;
};

const NOW = "2026-11-10T00:00:00.000Z";
const EARLIER = "2026-10-21T03:04:05.000Z";

let pg: LivePg | undefined;
before(async () => { if (URL_) {pg = await livePg(URL_);} });
after(async () => { await pg?.close(); });

const dbFor = (userId: string): Query => async (sql, params = []) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("access_tokens")) {
    return {
      rows: [{
        id: userId, display_name: "민아", locale: "ko", plan: "FREE", subscription_status: "NONE",
        stripe_customer_id: null, period_ends_at: null, created_at: EARLIER, token_expires_at: "2099-01-01T00:00:00Z",
        is_employer: true, company_id: null, company_role: null, email: "mina@push.app", provider: "email",
      }],
      rowCount: 1,
    };
  }
  return pg!.query(sql, params);
};

const putTerms = async (userId: string, body: unknown) => {
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1/me/consents/terms", {
    method: "PUT",
    headers: { authorization: "Bearer consent-test", "content-type": "application/json" },
    body: JSON.stringify(body),
  }), env, { query: dbFor(userId), now: () => new Date(NOW) });
  const text = await res.text();
  return { status: res.status, body: text ? parseAs<ConsentBody>(text) : null };
};

const putConsents = async (userId: string, body: unknown) => {
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1/me/consents", {
    method: "PUT",
    headers: { authorization: "Bearer consent-test", "content-type": "application/json" },
    body: JSON.stringify(body),
  }), env, { query: dbFor(userId), now: () => new Date(NOW) });
  const text = await res.text();
  return { status: res.status, body: text ? parseAs<ConsentBody>(text) : null };
};

const getConsents = async (userId: string) => {
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1/me/consents", {
    headers: { authorization: "Bearer consent-test" },
  }), env, { query: dbFor(userId), now: () => new Date(NOW) });
  const text = await res.text();
  return { status: res.status, body: text ? parseAs<ConsentBody>(text) : null };
};

const agree = (termsVersion: string) => ({ age14: true, serviceTerms: true, privacy: true, termsVersion });

test("the same terms version keeps the timestamps and a new version keeps one history row", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const user = crypto.randomUUID();
  await pg.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, plan, created_at) VALUES ($1::uuid, 'test', $1::uuid::text, 'consent fixture', 'FREE', $2::timestamptz)",
    [user, EARLIER],
  );
  await pg.query(
    `INSERT INTO user_consents (user_id, reference_data, updated_at, terms_version, age14_at, service_terms_at, privacy_at, marketing, marketing_at)
     VALUES ($1::uuid, false, $2::timestamptz, '1.1', $2::timestamptz, $2::timestamptz, $2::timestamptz, true, $2::timestamptz)`,
    [user, EARLIER],
  );

  const same = await putTerms(user, agree("1.1"));
  assert.equal(same.status, 200, JSON.stringify(same.body));
  assert.equal(same.body?.data.terms.version, "1.1");
  assert.equal(same.body?.data.terms.age14At, "2026-10-21T03:04:05Z");
  assert.equal(same.body?.data.terms.marketing, true);
  const untouched = await pg.query("SELECT count(*)::int AS n FROM user_consent_history WHERE user_id = $1::uuid", [user]);
  assert.equal(untouched.rows[0].n, 0);

  const next = await putTerms(user, agree("1.3"));
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal(next.body?.data.terms.version, "1.3");
  assert.equal(next.body?.data.terms.age14At, "2026-11-10T00:00:00Z");
  assert.equal(next.body?.data.terms.marketing, true);
  const history = await pg.query(
    "SELECT terms_version, age14_at, service_terms_at, privacy_at FROM user_consent_history WHERE user_id = $1::uuid",
    [user],
  );
  assert.equal(history.rows.length, 1);
  assert.equal(history.rows[0].terms_version, "1.1");
  assert.equal(new Date(String(history.rows[0].age14_at)).toISOString(), new Date(EARLIER).toISOString());
  assert.equal(String(history.rows[0].age14_at), String(history.rows[0].service_terms_at));
  assert.equal(String(history.rows[0].age14_at), String(history.rows[0].privacy_at));

  const again = await putTerms(user, agree("1.3"));
  assert.equal(again.status, 200);
  assert.equal(again.body?.data.terms.age14At, "2026-11-10T00:00:00Z");
  const stillOne = await pg.query("SELECT count(*)::int AS n FROM user_consent_history WHERE user_id = $1::uuid", [user]);
  assert.equal(stillOne.rows[0].n, 1);

  await pg.query("DELETE FROM users WHERE id = $1::uuid", [user]);
  const gone = await pg.query("SELECT count(*)::int AS n FROM user_consent_history WHERE user_id = $1::uuid", [user]);
  assert.equal(gone.rows[0].n, 0);
});

test("a stored placeholder version is archived when the user agrees again", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const user = crypto.randomUUID();
  await pg.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, plan, created_at) VALUES ($1::uuid, 'test', $1::uuid::text, 'legacy fixture', 'FREE', $2::timestamptz)",
    [user, EARLIER],
  );
  await pg.query(
    `INSERT INTO user_consents (user_id, reference_data, updated_at, terms_version, age14_at, service_terms_at, privacy_at)
     VALUES ($1::uuid, false, $2::timestamptz, '2026-10-29', $2::timestamptz, $2::timestamptz, $2::timestamptz)`,
    [user, EARLIER],
  );
  const res = await putTerms(user, agree("1.1"));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body?.data.terms.version, "1.1");
  assert.equal(res.body?.data.terms.age14At, "2026-11-10T00:00:00Z");
  const history = await pg.query(
    "SELECT terms_version FROM user_consent_history WHERE user_id = $1::uuid",
    [user],
  );
  assert.deepEqual(history.rows.map((row) => row.terms_version), ["2026-10-29"]);
  await pg.query("DELETE FROM users WHERE id = $1::uuid", [user]);
});

test("every marketing choice from either consent endpoint is recorded with its time", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const user = crypto.randomUUID();
  await pg.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, plan, created_at) VALUES ($1::uuid, 'test', $1::uuid::text, 'marketing fixture', 'FREE', $2::timestamptz)",
    [user, EARLIER],
  );

  const on = await putConsents(user, { marketing: true });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  const off = await putConsents(user, { marketing: false });
  assert.equal(off.status, 200, JSON.stringify(off.body));

  const stored = await getConsents(user);
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  assert.equal(stored.body?.data.terms.marketing, false);
  assert.equal(stored.body?.data.terms.marketingAt, "2026-11-10T00:00:00Z");

  const events = await pg.query(
    "SELECT marketing, source FROM marketing_consent_events WHERE user_id = $1::uuid ORDER BY created_at, ctid",
    [user],
  );
  assert.deepEqual(events.rows.map((row) => [row.marketing, row.source]), [[true, "consents"], [false, "consents"]]);

  const terms = await putTerms(user, { marketing: true });
  assert.equal(terms.status, 200, JSON.stringify(terms.body));
  const all = await pg.query(
    "SELECT marketing, source FROM marketing_consent_events WHERE user_id = $1::uuid ORDER BY created_at, ctid",
    [user],
  );
  assert.deepEqual(all.rows.map((row) => [row.marketing, row.source]), [[true, "consents"], [false, "consents"], [true, "terms"]]);

  await pg.query("DELETE FROM users WHERE id = $1::uuid", [user]);
  const gone = await pg.query("SELECT count(*)::int AS n FROM marketing_consent_events WHERE user_id = $1::uuid", [user]);
  assert.equal(gone.rows[0].n, 0);
});

interface ConsentPut {
  referenceData?: boolean;
  referenceDataVersion?: string;
  aiTransfer?: boolean;
  aiTransferVersion?: string;
  aiTransferDeclinedVersion?: string;
}

interface TransferView {
  version: string | null;
  at: string | null;
  aiTransferValid: boolean;
  noticeVersion: string;
  updateOffered: boolean;
}

interface ConsentReply {
  data: {
    referenceData: boolean;
    referenceConsent: { available: boolean; version: string | null; askAgain: boolean };
    aiTransfer: TransferView;
  };
  error: { details: { field: string } };
}

/** Reads the consents of a user, or changes them first when a body is given. */
const consents = async (user: string, body?: ConsentPut, settings: CoreEnv = env, now = NOW): Promise<{ status: number; body: ConsentReply }> => {
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1/me/consents", {
    method: body ? "PUT" : "GET",
    headers: { authorization: "Bearer consent-test", "content-type": "application/json" },
    body: body && JSON.stringify(body),
  }), settings, { query: dbFor(user), now: () => new Date(now), fetch: async () => new Response("{}") });
  const reply: ConsentReply = await res.json();
  return { status: res.status, body: reply };
};

test("the current AI transfer notice queues the scans kept unread, once", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const user = crypto.randomUUID();
  await pg.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, plan, created_at) VALUES ($1::uuid, 'test', $1::uuid::text, 'scan fixture', 'FREE', $2::timestamptz)",
    [user, EARLIER]);
  const scan = crypto.randomUUID();
  for (const [id, quality] of [[scan, "UNREADABLE"], [crypto.randomUUID(), "READABLE"]]) {
    await pg.query(
      `INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, created_at, object_key, text_quality)
       VALUES ($1::uuid, $2::uuid, 'cv.pdf', 'application/pdf', 4, $1::uuid::text, 'p', 'STORED', $3::timestamptz, 'k/' || $1::uuid::text, $4)`,
      [id, user, EARLIER, quality]);
  }
  const put = async (body: ConsentPut) => {
    assert.equal((await consents(user, body)).status, 200);
  };
  const queued = async (): Promise<Array<string>> =>
    (await pg!.query("SELECT payload->>'sourceId' AS source_id FROM ai_jobs WHERE user_id = $1::uuid AND type = 'ingest'", [user])).rows.map((row) => String(row.source_id));
  await put({ referenceData: false });
  assert.deepEqual(await queued(), []);
  await put({ referenceData: true });
  assert.deepEqual(await queued(), [], "an older notice does not name the company that reads scans");
  await put({ aiTransfer: true, aiTransferVersion: "2.0" });
  assert.deepEqual(await queued(), [scan]);
  await put({ aiTransfer: true, aiTransferVersion: "2.0" });
  assert.deepEqual(await queued(), [scan], "agreeing again queues nothing");
});

test("AI transfer versions: which are current, and an older app never lowers one", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const user = crypto.randomUUID();
  await pg.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, plan, created_at) VALUES ($1::uuid, 'test', $1::uuid::text, 'transfer fixture', 'FREE', $2::timestamptz)",
    [user, EARLIER]);
  const send = (body?: ConsentPut) => consents(user, body);
  const state = async (body?: ConsentPut): Promise<[string | null, boolean]> => {
    const { data } = (await send(body)).body;
    return [data.aiTransfer.version, data.aiTransfer.aiTransferValid];
  };
  assert.deepEqual(await state(), [null, false]);
  assert.deepEqual(await state({ aiTransfer: true }), ["1.0", false]);
  // An employer account agrees on the web with its own text and may do so without touching the reference data.
  assert.deepEqual(await state({ aiTransfer: true, aiTransferVersion: "web-employer-1.0" }), ["web-employer-1.0", true]);
  assert.deepEqual(await state({ aiTransfer: true, aiTransferVersion: "web-employer-1.1" }), ["web-employer-1.1", true]);
  assert.deepEqual(await state({ aiTransfer: true, aiTransferVersion: "2.0" }), ["2.0", true]);
  assert.deepEqual(await state({ referenceData: true }), ["2.0", true]);
  assert.deepEqual(await state({ aiTransfer: true, aiTransferVersion: "1.0" }), ["2.0", true]);
  assert.deepEqual(await state({ aiTransfer: false }), [null, false]);
});

test("reference data is not offered: nobody is asked again and no wording turns it on", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const user = crypto.randomUUID();
  await pg.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, plan, created_at) VALUES ($1::uuid, 'test', $1::uuid::text, 'reference fixture', 'FREE', $2::timestamptz)",
    [user, EARLIER]);
  await pg.query("INSERT INTO user_consents (user_id, reference_data, reference_cancelled_at) VALUES ($1::uuid, false, $2::timestamptz)", [user, EARLIER]);
  const send = (body?: ConsentPut) => consents(user, body);
  assert.equal((await send()).body.data.referenceConsent.askAgain, false);
  const wrong = await send({ referenceData: true, referenceDataVersion: "1.0" });
  assert.deepEqual([wrong.status, wrong.body.error.details.field], [400, "referenceDataVersion"]);
  const older = (await send({ referenceData: true })).body.data;
  assert.deepEqual([older.referenceData, older.referenceConsent.askAgain], [false, false], "an older app names no version");
  const off = (await send({ referenceData: false })).body.data;
  assert.deepEqual([off.referenceData, off.referenceConsent.askAgain], [false, false], "no version is not an answer");
  const answered = (await send({ referenceData: false, referenceDataVersion: "2.0" })).body.data;
  assert.deepEqual([answered.referenceConsent.version, answered.referenceConsent.askAgain], ["2.0", false]);
  const on = (await send({ referenceData: true, referenceDataVersion: "2.0" })).body.data;
  assert.deepEqual([on.referenceData, on.referenceConsent.available, on.referenceConsent.version], [false, false, "2.0"]);
  const stored = await pg.query("SELECT reference_data FROM user_consents WHERE user_id = $1::uuid", [user]);
  assert.equal(stored.rows[0].reference_data, false);
});

test("every agreement and withdrawal keeps its version and time, and access reads the latest state", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const user = crypto.randomUUID();
  await pg.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, plan, created_at) VALUES ($1::uuid, 'test', $1::uuid::text, 'history fixture', 'FREE', $2::timestamptz)",
    [user, EARLIER]);
  const events = async (kind: string) => (await pg!.query(
    "SELECT version, agreed, at FROM user_agreement_events WHERE user_id = $1::uuid AND kind = $2::text ORDER BY xmin::text::bigint", [user, kind])).rows;
  const states = async (kind: string) => (await events(kind)).map((row) => [row.version, row.agreed]);
  const steps = [
    { aiTransfer: true, aiTransferVersion: "2.0" }, { aiTransfer: false }, { aiTransfer: false },
    { aiTransfer: true, aiTransferVersion: "web-employer-1.0" }, { aiTransfer: false },
    { conversationMemory: true, conversationMemoryVersion: "1.1" }, { conversationMemory: false }, { marketing: true },
  ];
  for (const step of steps) {assert.equal((await putConsents(user, step)).status, 200);}
  assert.deepEqual(await states("AI_TRANSFER"), [["2.0", true], ["2.0", false], ["web-employer-1.0", true], ["web-employer-1.0", false]]);
  assert.deepEqual(await states("CONVERSATION_MEMORY"), [["1.1", true], ["1.1", false]]);
  assert.deepEqual(await states("REFERENCE_DATA"), []);
  const [agreed] = await events("AI_TRANSFER");
  assert.equal(new Date(String(agreed.at)).toISOString(), NOW);
  assert.equal((await consents(user)).body.data.aiTransfer.aiTransferValid, false);

  await pg.query("DELETE FROM users WHERE id = $1::uuid", [user]);
  assert.deepEqual(await events("AI_TRANSFER"), []);
});

const KOREAN_TODAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
}).format(new Date());
const COVERED: CoreEnv = { APP_ENV: "production", TERMS_1_5_PUBLISHED_ON: KOREAN_TODAY };
const NOON = `${KOREAN_TODAY}T03:00:00.000Z`;

const person = async (termsVersion: string): Promise<string> => {
  const user = crypto.randomUUID();
  await pg!.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, plan, created_at) VALUES ($1::uuid, 'test', $1::uuid::text, 'notice fixture', 'FREE', $2::timestamptz)",
    [user, EARLIER]);
  await pg!.query(
    `INSERT INTO user_consents (user_id, reference_data, updated_at, terms_version, age14_at, service_terms_at, privacy_at)
     VALUES ($1::uuid, false, $2::timestamptz, $3, $2::timestamptz, $2::timestamptz, $2::timestamptz)`,
    [user, EARLIER, termsVersion]);
  return user;
};

const show = async (user: string, settings: CoreEnv, body?: ConsentPut): Promise<TransferView> => {
  const res = await consents(user, body, settings, NOON);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data.aiTransfer;
};

const transferRow = async (user: string) => (await pg!.query(
  "SELECT ai_transfer_version, ai_transfer_at, ai_transfer_declined_version FROM user_consents WHERE user_id = $1::uuid",
  [user])).rows[0];

const offerStaysOff = (seen: TransferView) => {
  assert.equal(seen.noticeVersion, "2.0");
  assert.equal(seen.updateOffered, false);
};

test("terms 1.5 offers the AI transfer text 2.1 once, and an older text never replaces it", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const made: Array<string> = [];
  try {
    const on14 = await person("1.4");
    made.push(on14);
    const oldTerms = await show(on14, COVERED, { aiTransfer: true, aiTransferVersion: "2.0" });
    assert.equal(oldTerms.noticeVersion, "2.0");
    assert.equal(oldTerms.updateOffered, false);

    const user = await person("1.5");
    made.push(user);
    const offered = await show(user, COVERED, { aiTransfer: true, aiTransferVersion: "2.0" });
    assert.equal(offered.noticeVersion, "2.1");
    assert.equal(offered.updateOffered, true);
    assert.equal(offered.aiTransferValid, true);
    assert.equal(offered.version, "2.0");

    const declined = await show(user, COVERED, { aiTransferDeclinedVersion: "2.1" });
    assert.equal(declined.updateOffered, false);
    assert.equal(declined.version, "2.0");
    assert.equal(declined.aiTransferValid, true);
    assert.equal(declined.at, offered.at);

    const agreed = await show(user, COVERED, { aiTransfer: true, aiTransferVersion: "2.1" });
    assert.equal(agreed.version, "2.1");
    assert.equal(agreed.updateOffered, false);
    assert.equal((await transferRow(user)).ai_transfer_declined_version, null);

    const sentOld = await show(user, COVERED, { aiTransfer: true, aiTransferVersion: "2.0" });
    const sentPlain = await show(user, COVERED, { aiTransfer: true });
    assert.equal(sentOld.version, "2.1");
    assert.equal(sentPlain.version, "2.1");
    assert.equal(sentOld.at, agreed.at);
    assert.equal(sentPlain.at, agreed.at);

    await show(user, COVERED, { aiTransfer: false });
    const renewed = await show(user, COVERED, { aiTransfer: true, aiTransferVersion: "2.0" });
    assert.equal(renewed.version, "2.0");
    assert.equal(renewed.updateOffered, true);

    const held = await person("1.5");
    made.push(held);
    await show(held, COVERED, { aiTransfer: true, aiTransferVersion: "2.0" });
    for (const body of [{ aiTransferDeclinedVersion: "3.0" }, { aiTransferDeclinedVersion: "2.1", aiTransfer: true }] as const) {
      const before = await transferRow(held);
      const res = await consents(held, body, COVERED, NOON);
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.details.field, "aiTransferDeclinedVersion");
      assert.deepEqual(await transferRow(held), before);
    }

    const employer = await person("1.5");
    made.push(employer);
    const web = await show(employer, COVERED, { aiTransfer: true, aiTransferVersion: "web-employer-1.1" });
    assert.equal(web.updateOffered, false);
  } finally {
    for (const user of made) {await pg.query("DELETE FROM users WHERE id = $1::uuid", [user]);}
  }
});

test("without TERMS_1_5_PUBLISHED_ON the notice stays 2.0 and the update is not offered", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const made: Array<string> = [];
  try {
    const on14 = await person("1.4");
    made.push(on14);
    offerStaysOff(await show(on14, env, { aiTransfer: true, aiTransferVersion: "2.0" }));

    const user = await person("1.5");
    made.push(user);
    const agreed20 = await show(user, env, { aiTransfer: true, aiTransferVersion: "2.0" });
    offerStaysOff(agreed20);
    offerStaysOff(await show(user, env, { aiTransferDeclinedVersion: "2.1" }));
    const agreed21 = await show(user, env, { aiTransfer: true, aiTransferVersion: "2.1" });
    offerStaysOff(agreed21);
    offerStaysOff(await show(user, env, { aiTransfer: true, aiTransferVersion: "2.0" }));
    offerStaysOff(await show(user, env, { aiTransfer: true }));
    offerStaysOff(await show(user, env, { aiTransfer: false }));
    offerStaysOff(await show(user, env, { aiTransfer: true, aiTransferVersion: "2.0" }));

    const held = await person("1.5");
    made.push(held);
    await show(held, env, { aiTransfer: true, aiTransferVersion: "2.0" });
    const refused = await consents(held, { aiTransferDeclinedVersion: "3.0" }, env, NOON);
    assert.equal(refused.status, 400);
    offerStaysOff((await consents(held, undefined, env, NOON)).body.data.aiTransfer);
    const together = await consents(held, { aiTransferDeclinedVersion: "2.1", aiTransfer: true }, env, NOON);
    assert.equal(together.status, 400);
    offerStaysOff((await consents(held, undefined, env, NOON)).body.data.aiTransfer);

    const employer = await person("1.5");
    made.push(employer);
    offerStaysOff(await show(employer, env, { aiTransfer: true, aiTransferVersion: "web-employer-1.1" }));
  } finally {
    for (const user of made) {await pg.query("DELETE FROM users WHERE id = $1::uuid", [user]);}
  }
});
