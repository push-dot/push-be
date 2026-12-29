import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { verifyCodeRequest } from "../../code-api/src/hmac.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";
import { CONVERSATION_MEMORY_VERSION } from "../src/routes/consents.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { parseJson } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const NOW = "2026-10-21T00:00:00.000Z";
const STORED_AT = "2026-10-21T03:04:05.000Z";
const PATH = "/api/v1/me/consents";

type Call = { sql: string; params: Array<unknown> };
type Terms = {
  version: string | null;
  age14At: string | null;
  serviceTermsAt: string | null;
  privacyAt: string | null;
  marketing: boolean;
  marketingAt: string | null;
  termsValid: boolean;
};
type AiTransfer = { version: string | null; at: string | null; aiTransferValid: boolean; noticeVersion: string; updateOffered: boolean };
type Memory = { enabled: boolean; consentVersion: string; coversSavedMemories: boolean; version: string | null; at: string | null };
type ConsentBody = { data: { referenceData: boolean; updatedAt: string | null; terms: Terms; aiTransfer: AiTransfer; conversationMemory: Memory } };
const EMPTY_AI: AiTransfer = { version: null, at: null, aiTransferValid: false, noticeVersion: "2.0", updateOffered: false };
const NO_REFERENCE = { available: false, version: null, at: null, askAgain: false };
const NO_MEMORY: Memory = { enabled: false, consentVersion: "1.1", coversSavedMemories: false, version: null, at: null };
const EMPTY_TERMS: Terms = {
  version: null,
  age14At: null,
  serviceTermsAt: null,
  privacyAt: null,
  marketing: false,
  marketingAt: null,
  termsValid: false,
};
type Err = { error: { code: string; details: { field?: string } | null } };

const APP_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();

const env = (): CoreEnv => ({ APP_ENV: "production" });

const deps = (query: Deps["query"]): Deps => ({ query, now: () => new Date(NOW) });

const tokenRow = (plan = "FREE") => ({
  id: USER,
  display_name: "Ada",
  locale: "ko",
  plan,
  subscription_status: "NONE",
  created_at: NOW,
  token_expires_at: "2099-01-01T00:00:00Z",
  is_employer: false,
  consented_terms_version: TERMS_VERSION,
});

const authed = (seen: Array<Call>, extra: Deps["query"], plan?: string): Deps["query"] => async (sql, params = []) => {
  seen.push({ sql, params });
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("access_tokens")) {return { rows: [tokenRow(plan)], rowCount: 1 };}
  return extra(sql, params);
};

const empty = { rows: [] as Array<Row>, rowCount: 0 };

const get = (): Request => new Request("https://core.example" + PATH, {
  headers: { authorization: "Bearer secret-token" },
});

const put = (body: unknown): Request => new Request("https://core.example" + PATH, {
  method: "PUT",
  headers: { authorization: "Bearer secret-token", "content-type": "application/json" },
  body: JSON.stringify(body),
});

const read = async (res: Response): Promise<ConsentBody> => parseJson<ConsentBody>(await res.text());

const consentSql = (seen: Array<Call>, verb: string): Array<Call> =>
  seen.filter((call) => call.sql.includes("user_consents") || call.sql.includes("reference_samples"))
    .filter((call) => call.sql.includes(verb));

test("missing consent row is false and does not insert", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(get(), env(), deps(authed(seen, async () => empty)));
  assert.equal(res.status, 200);
  const body = await read(res);
  assert.deepEqual(Object.keys(body.data), ["referenceData", "updatedAt", "referenceConsent", "terms", "aiTransfer", "conversationMemory"]);
  assert.deepEqual(body.data, { referenceData: false, updatedAt: null, referenceConsent: NO_REFERENCE, terms: EMPTY_TERMS, aiTransfer: EMPTY_AI, conversationMemory: NO_MEMORY });
  const select = seen.find((call) => call.sql.startsWith("SELECT reference_data"));
  assert.deepEqual(select?.params, [USER]);
  assert.equal(consentSql(seen, "INSERT").length, 0);
  assert.equal(consentSql(seen, "DELETE").length, 0);
});

test("a stored reference agreement counts as off while the feature is not offered", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(get(), env(), deps(authed(seen, async (sql) => {
    if (sql.includes("user_consents")) {
      return { rows: [{ reference_data: true, updated_at: STORED_AT }], rowCount: 1 };
    }
    return empty;
  })));
  assert.equal(res.status, 200);
  const body = await read(res);
  assert.deepEqual(body.data, { referenceData: false, updatedAt: "2026-10-21T03:04:05Z", referenceConsent: NO_REFERENCE, terms: EMPTY_TERMS, aiTransfer: EMPTY_AI, conversationMemory: NO_MEMORY });
  assert.equal(consentSql(seen, "INSERT").length, 0);
});

test("an older app that sends only referenceData true agrees to the AI transfer and turns nothing else on", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(put({ referenceData: true }), env(), deps(authed(seen, async (sql) => {
    if (sql.startsWith("SELECT reference_data")) {
      return { rows: [{ reference_data: true, updated_at: NOW, ai_transfer_version: "1.0", ai_transfer_at: NOW }], rowCount: 1 };
    }
    return empty;
  })));
  assert.equal(res.status, 200);
  const body = await read(res);
  assert.deepEqual(Object.keys(body.data), ["referenceData", "updatedAt", "referenceConsent", "terms", "aiTransfer", "conversationMemory"]);
  assert.deepEqual(body.data, {
    referenceData: false,
    updatedAt: "2026-10-21T00:00:00Z",
    referenceConsent: NO_REFERENCE,
    terms: EMPTY_TERMS,
    aiTransfer: { version: "1.0", at: "2026-10-21T00:00:00Z", aiTransferValid: false, noticeVersion: "2.0", updateOffered: false },
    conversationMemory: NO_MEMORY,
  });
  const upserts = seen.filter((call) => call.sql.includes("INSERT INTO user_consents"));
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].sql.includes("ai_transfer_at"), true);
  assert.deepEqual(upserts[0].params, [USER, "1.0", NOW]);
  assert.equal(seen.some((call) => call.sql.includes("reference_samples")), false);
});

test("agreeing to the AI transfer stores the disclosure version and the time", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const stored = async (sql: string) => sql.startsWith("SELECT reference_data")
    ? { rows: [{ reference_data: true, updated_at: NOW, ai_transfer_version: "1.0", ai_transfer_at: NOW }], rowCount: 1 }
    : empty;
  const res = await handle(put({ aiTransfer: true, aiTransferVersion: "1.0" }), env(), deps(authed(seen, stored)));
  assert.equal(res.status, 200);
  const body = await read(res);
  assert.deepEqual(body.data.aiTransfer, { version: "1.0", at: "2026-10-21T00:00:00Z", aiTransferValid: false, noticeVersion: "2.0", updateOffered: false });
  const upserts = seen.filter((call) => call.sql.includes("INSERT INTO user_consents"));
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].sql.includes("ai_transfer_at"), true);
  assert.deepEqual(upserts[0].params, [USER, "1.0", NOW]);
});

test("aiTransfer true alone leaves reference data alone", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(put({ aiTransfer: true }), env(), deps(authed(seen, async (sql) => {
    if (sql.startsWith("SELECT reference_data")) {
      return { rows: [{ reference_data: true, updated_at: STORED_AT, ai_transfer_version: "1.0", ai_transfer_at: NOW }], rowCount: 1 };
    }
    return empty;
  })));
  assert.equal(res.status, 200);
  const body = await read(res);
  assert.equal(body.data.referenceData, false);
  assert.equal(body.data.updatedAt, "2026-10-21T03:04:05Z");
  const upserts = seen.filter((call) => call.sql.includes("INSERT INTO user_consents"));
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].sql.includes("ai_transfer_at"), true);
  assert.deepEqual(upserts[0].params, [USER, "1.0", NOW]);
  assert.equal(seen.some((call) => call.sql.includes("reference_samples")), false);
});

test("aiTransfer false clears only the AI transfer", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(put({ aiTransfer: false }), env(), deps(authed(seen, async () => empty)));
  assert.equal(res.status, 200);
  const upserts = seen.filter((call) => call.sql.includes("INSERT INTO user_consents"));
  assert.equal(upserts.length, 1);
  assert.match(upserts[0].sql, /ai_transfer_version = NULL, ai_transfer_at = NULL/);
  assert.deepEqual(upserts[0].params, [USER]);
  assert.equal(seen.some((call) => call.sql.includes("reference_samples")), false);
});

test("an AI transfer version without referenceData true is a validation error", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(put({ referenceData: false, aiTransferVersion: "1.0" }), env(), deps(authed(seen, async () => empty)));
  assert.equal(res.status, 400);
  const body = parseJson<Err>(await res.text());
  assert.equal(body.error.details?.field, "aiTransferVersion");
  assert.equal(seen.some((call) => call.sql.includes("INSERT INTO user_consents")), false);
});

test("the AI transfer is agreed to and withdrawn without reference data", async () => {
  for (const [aiTransfer, version] of [[true, "1.0"], [false, null]] as const) {
    resetLimits();
    const seen: Array<Call> = [];
    const res = await handle(put({ aiTransfer }), env(), deps(authed(seen, async () => empty)));
    assert.equal(res.status, 200);
    const writes = seen.filter((call) => call.sql.includes("INSERT INTO user_consents"));
    assert.equal(writes.length, 1);
    assert.match(writes[0].sql, /ai_transfer_version/);
    assert.deepEqual(writes[0].params, version ? [USER, version, NOW] : [USER]);
  }
});

test("taking the AI transfer agreement back turns off the key of every run that is going", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const sent: Array<{ url: string; method?: string; body: unknown }> = [];
  let down = 1;
  const res = await handle(put({ aiTransfer: false }), { ...env(), OPENROUTER_PROVISIONING_KEY: "provisioning" }, {
    ...deps(authed(seen, async (sql) => (sql.includes("managed_key_hash") ? { rows: [{ hash: "h1" }, { hash: "h2" }], rowCount: 2 } : empty))),
    fetch: async (input, init) => {
      if (down > 0) {down -= 1; throw new Error("network");}
      sent.push({ url: String(input), method: init?.method, body: init?.body });
      return Response.json({});
    },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(new Set(sent.map((call) => `${call.method} ${new URL(call.url).pathname} ${String(call.body)}`)), new Set([
    'PATCH /api/v1/keys/h1 {"disabled":true}', 'PATCH /api/v1/keys/h2 {"disabled":true}',
  ]));
  const cleared = seen.findIndex((call) => call.sql.includes("ai_transfer_at = NULL"));
  assert.ok(cleared >= 0 && cleared < seen.findIndex((call) => call.sql.includes("managed_key_hash")), "no new key can be made once the live ones are read");
});

test("taking the AI transfer agreement back stops the running Code turns and project runs, and stands when a stop fails", async () => {
  for (const broken of [false, true]) {
    resetLimits();
    const stops: Array<Request> = [];
    const github: Array<string> = [];
    const e = {
      ...env(), CODE_HMAC_SECRET: "code-hmac-secret", GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: APP_KEY,
      CODE: { fetch: async (request: Request) => { stops.push(request); if (broken) {throw new Error("down");} return Response.json({ data: {} }, { status: 202 }); } },
    };
    const res = await handle(put({ aiTransfer: false }), e, {
      ...deps(authed([], async (sql) => {
        if (sql.includes("code.code_sessions")) {return { rows: [{ id: "s1" }, { id: "s2" }], rowCount: 2 };}
        if (sql.includes("FROM cli_runs")) {return { rows: [{ repo_full_name: "ada/app", workflow_run_id: "77", installation_id: "5" }], rowCount: 1 };}
        return empty;
      }, "PRO")),
      fetch: async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        github.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
        if (broken) {return new Response("no", { status: 500 });}
        return url.endsWith("/access_tokens") ? Response.json({ token: "ghs_x" }, { status: 201 }) : new Response("{}", { status: 202 });
      },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(new Set(stops.map((r) => new URL(r.url).pathname)), new Set(["s1", "s2"].map((id) => `/api/v1/code/sessions/${id}/stream/cancel`)));
    const verified = await verifyCodeRequest(stops[0], "code-hmac-secret", Date.parse(NOW));
    assert.ok(!(verified instanceof Response) && verified.audience === "user" && verified.nonce !== "");
    assert.equal(github.includes("POST /repos/ada/app/actions/runs/77/cancel"), !broken);
  }
});

test("turning reference data off deletes samples, stores false, and keeps the AI transfer", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(put({ referenceData: false }), env(), deps(authed(seen, async (sql) => {
    if (sql.startsWith("SELECT reference_data")) {
      return { rows: [{ reference_data: false, updated_at: NOW, ai_transfer_version: "1.0", ai_transfer_at: STORED_AT }], rowCount: 1 };
    }
    return empty;
  })));
  assert.equal(res.status, 200);
  const body = await read(res);
  assert.deepEqual(body.data, {
    referenceData: false,
    updatedAt: "2026-10-21T00:00:00Z",
    referenceConsent: NO_REFERENCE,
    terms: EMPTY_TERMS,
    aiTransfer: { version: "1.0", at: "2026-10-21T03:04:05Z", aiTransferValid: false, noticeVersion: "2.0", updateOffered: false },
    conversationMemory: NO_MEMORY,
  });
  const deleted = seen.find((call) => call.sql.includes("reference_samples"));
  assert.equal(deleted?.sql, "DELETE FROM reference_samples WHERE source_user_id = $1");
  assert.deepEqual(deleted?.params, [USER]);
  const upserts = seen.filter((call) => call.sql.includes("INSERT INTO user_consents"));
  assert.equal(upserts.length, 1);
  assert.deepEqual(upserts[0].params, [USER, false, NOW, null]);
  assert.equal(upserts[0].sql.includes("ai_transfer"), false);
  const deleteAt = seen.findIndex((call) => call.sql.includes("reference_samples"));
  const upsertAt = seen.findIndex((call) => call.sql.includes("INSERT INTO user_consents"));
  assert.equal(upsertAt < deleteAt, true);
});

test("a non-boolean referenceData is a validation error", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(put({ referenceData: "true" }), env(), deps(authed(seen, async () => empty)));
  assert.equal(res.status, 400);
  const body = parseJson<Err>(await res.text());
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.equal(body.error.details?.field, "referenceData");
  assert.equal(consentSql(seen, "INSERT").length, 0);
  assert.equal(consentSql(seen, "DELETE").length, 0);
});

test("marketing alone stores the choice and records the event", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(put({ marketing: true }), env(), deps(authed(seen, async () => empty)));
  assert.equal(res.status, 200);
  const upserts = seen.filter((call) => call.sql.includes("INSERT INTO user_consents"));
  assert.equal(upserts.length, 1);
  assert.deepEqual(upserts[0].params, [USER, NOW, true]);
  const event = seen.find((call) => call.sql.includes("marketing_consent_events"));
  assert.ok(event);
  assert.match(event.sql, /INSERT INTO marketing_consent_events/);
  assert.deepEqual(event.params.slice(1), [USER, true, "consents", NOW]);
});

test("a non-boolean marketing is a validation error", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(put({ marketing: "yes" }), env(), deps(authed(seen, async () => empty)));
  assert.equal(res.status, 400);
  const body = parseJson<Err>(await res.text());
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.equal(body.error.details?.field, "marketing");
  assert.equal(seen.some((call) => call.sql.includes("marketing_consent")), false);
});

const termsPut = (body: unknown): Request => new Request("https://core.example" + PATH + "/terms", {
  method: "PUT",
  headers: { authorization: "Bearer secret-token", "content-type": "application/json" },
  body: JSON.stringify(body),
});

const agreedRow = (version: string, marketing: boolean) => ({
  reference_data: false,
  updated_at: NOW,
  terms_version: version,
  age14_at: NOW,
  service_terms_at: NOW,
  privacy_at: NOW,
  marketing,
  marketing_at: NOW,
});

test("signup terms store the version and marketing, and the default version is used", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(termsPut({
    age14: true, serviceTerms: true, privacy: true, marketing: true, termsVersion: "1.3",
  }), env(), deps(authed(seen, async (sql) => {
    if (sql.includes("INSERT INTO user_consents")) {return empty;}
    if (sql.includes("FROM user_consents")) {return { rows: [agreedRow("1.3", true)], rowCount: 1 };}
    return empty;
  })));
  assert.equal(res.status, 200);
  const body = await read(res);
  assert.equal(body.data.referenceData, false);
  assert.equal(body.data.terms.version, "1.3");
  assert.equal(body.data.terms.marketing, true);
  assert.equal(body.data.terms.age14At, "2026-10-21T00:00:00Z");
  const upsert = seen.find((call) => call.sql.includes("INSERT INTO user_consents"));
  assert.match(upsert?.sql ?? "", /COALESCE\(user_consents\.terms_version/);
  // Uncast parameters made Postgres reject the statement (inconsistent types for $2).
  assert.deepEqual((upsert?.sql ?? "").match(/\$[2-6](?!::)/g), null);
  assert.deepEqual(upsert?.params, [USER, NOW, true, "1.3", true, true]);

  resetLimits();
  const again: Array<Call> = [];
  const omitted = await handle(termsPut({ age14: true, serviceTerms: true, privacy: true }), env(), deps(authed(again, async () => empty)));
  assert.equal(omitted.status, 200);
  const fallback = again.find((call) => call.sql.includes("INSERT INTO user_consents"));
  assert.deepEqual(fallback?.params, [USER, NOW, true, TERMS_VERSION, false, false]);
});

test("required terms cannot be turned off or agreed one at a time", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const off = await handle(termsPut({ age14: false, serviceTerms: true, privacy: true }), env(), deps(authed(seen, async () => empty)));
  assert.equal(off.status, 400);
  assert.equal((parseJson<Err>(await off.text())).error.details?.field, "age14");
  const partial = await handle(termsPut({ age14: true }), env(), deps(authed(seen, async () => empty)));
  assert.equal(partial.status, 400);
  assert.equal((parseJson<Err>(await partial.text())).error.details?.field, "serviceTerms");
  const none = await handle(termsPut({}), env(), deps(authed(seen, async () => empty)));
  assert.equal(none.status, 400);
  assert.equal(consentSql(seen, "INSERT").length, 0);
});

test("marketing can change without restating the required terms", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(termsPut({ marketing: false }), env(), deps(authed(seen, async (sql) => {
    if (sql.includes("INSERT INTO user_consents")) {return empty;}
    if (sql.includes("FROM user_consents")) {
      return { rows: [{ reference_data: true, updated_at: STORED_AT, marketing: false }], rowCount: 1 };
    }
    return empty;
  })));
  assert.equal(res.status, 200);
  const body = await read(res);
  assert.equal(body.data.referenceData, false);
  assert.equal(body.data.terms.marketing, false);
  assert.equal(body.data.terms.version, null);
  const upsert = seen.find((call) => call.sql.includes("INSERT INTO user_consents"));
  assert.deepEqual(upsert?.params, [USER, NOW, false, null, true, false]);
});

test("the same terms version is idempotent and a new version archives the old agreement", async () => {
  resetLimits();
  const same: Array<Call> = [];
  const sameRes = await handle(termsPut({
    age14: true, serviceTerms: true, privacy: true, termsVersion: "1.1",
  }), env(), deps(authed(same, async (sql) => {
    if (sql.includes("FROM user_consents")) {return { rows: [agreedRow("1.1", false)], rowCount: 1 };}
    return empty;
  })));
  assert.equal(sameRes.status, 200);
  assert.equal((await read(sameRes)).data.terms.version, "1.1");
  assert.equal(same.some((call) => call.sql.includes("user_consent_history")), false);
  const kept = same.find((call) => call.sql.includes("INSERT INTO user_consents"));
  assert.match(kept?.sql ?? "", /COALESCE\(user_consents\.terms_version/);
  assert.deepEqual(kept?.params, [USER, NOW, true, "1.1", false, false]);

  resetLimits();
  const next: Array<Call> = [];
  let stored = agreedRow("1.1", true);
  const nextRes = await handle(termsPut({
    age14: true, serviceTerms: true, privacy: true, termsVersion: "1.3",
  }), env(), deps(authed(next, async (sql) => {
    if (sql.includes("user_consent_history")) {
      assert.match(sql, /INSERT INTO user_consent_history/);
      assert.match(sql, /UPDATE user_consents SET terms_version/);
      stored = agreedRow("1.3", true);
      return empty;
    }
    if (sql.includes("FROM user_consents")) {return { rows: [stored], rowCount: 1 };}
    return empty;
  })));
  assert.equal(nextRes.status, 200);
  assert.equal((await read(nextRes)).data.terms.version, "1.3");
  const archived = next.find((call) => call.sql.includes("user_consent_history"));
  assert.ok(archived);
  assert.equal(next.some((call) => call.sql.includes("COALESCE(user_consents.terms_version")), false);
  assert.deepEqual(archived.params.slice(0, 5), [USER, NOW, "1.3", false, false]);
  assert.equal(next.filter((call) => call.sql.includes("user_consent_history")).length, 1);

  resetLimits();
  const legacy: Array<Call> = [];
  await handle(termsPut({
    age14: true, serviceTerms: true, privacy: true, termsVersion: TERMS_VERSION,
  }), env(), deps(authed(legacy, async (sql) => {
    if (sql.includes("FROM user_consents")) {return { rows: [agreedRow("2026-10-29", false)], rowCount: 1 };}
    return empty;
  })));
  assert.equal(legacy.filter((call) => call.sql.includes("user_consent_history")).length, 1);
});

test("a version that cannot be agreed to is refused, and an older one keeps the stored agreement", async () => {
  for (const [version, now] of [["1.0", NOW], ["1.4", NOW], ["9.9", NOW], ["v9", NOW], ["", NOW], ["1.1", "2027-01-19T15:00:00Z"]] as const) {
    resetLimits();
    const seen: Array<Call> = [];
    const refused = await handle(termsPut({ age14: true, serviceTerms: true, privacy: true, termsVersion: version }), env(),
      { ...deps(authed(seen, async () => empty)), now: () => new Date(now) });
    assert.equal(refused.status, 400, version);
    assert.equal((parseJson<Err>(await refused.text())).error.details?.field, "termsVersion");
    assert.equal(consentSql(seen, "INSERT").length, 0);
  }

  resetLimits();
  const older: Array<Call> = [];
  const res = await handle(termsPut({ age14: true, serviceTerms: true, privacy: true, termsVersion: "1.1" }), env(), deps(authed(older, async (sql) => {
    if (sql.includes("FROM user_consents")) {return { rows: [agreedRow("1.3", false)], rowCount: 1 };}
    return empty;
  })));
  assert.equal(res.status, 200);
  assert.equal((await read(res)).data.terms.version, "1.3");
  assert.equal(older.some((call) => call.sql.includes("user_consent_history")), false);
});

test("the terms version is defined once and every consumer reads the same value", () => {
  const root = new URL("../../../", import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, root), "utf8");
  assert.equal(TERMS_VERSION, "1.3");
  // Only terms-versions.ts may declare it, and no source or contract file may hard-code another version.
  const declared = readdirSync(new URL("services/core-api/src/", root), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .filter((file) => /\bconst TERMS_VERSION\s*=/.test(read(`services/core-api/src/${file}`)));
  assert.deepEqual(declared, ["terms-versions.ts"]);
  for (const file of ["services/core-api/src/terms-versions.ts", "packages/contracts/spec/account.ts", "packages/contracts/spec/sign-in.ts", "packages/contracts/openapi.json", "packages/contracts/src/schema.ts"]) {
    assert.doesNotMatch(read(file), /2026-10-29/, file);
  }
  for (const file of ["packages/contracts/spec/account.ts", "packages/contracts/openapi.json", "packages/contracts/src/schema.ts"]) {
    assert.match(read(file), new RegExp(`Omitted version is ${TERMS_VERSION.replace(".", String.raw`\.`)}\\.`), file);
  }
});

test("conversation memory on stores the time and wording version and leaves reference data alone", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(put({ conversationMemory: true }), env(), deps(authed(seen, async (sql) => {
    if (sql.startsWith("SELECT reference_data")) {
      return { rows: [{ reference_data: true, updated_at: STORED_AT, conversation_memory: true, conversation_memory_at: NOW, conversation_memory_version: CONVERSATION_MEMORY_VERSION }], rowCount: 1 };
    }
    return empty;
  })));
  assert.equal(res.status, 200);
  const body = await read(res);
  assert.deepEqual(body.data.conversationMemory, { enabled: true, consentVersion: "1.1", coversSavedMemories: false, version: CONVERSATION_MEMORY_VERSION, at: "2026-10-21T00:00:00Z" });
  assert.equal(body.data.referenceData, false);
  assert.equal(body.data.updatedAt, "2026-10-21T03:04:05Z");
  const upsert = seen.find((call) => call.sql.includes("conversation_memory_version"));
  assert.deepEqual(upsert?.params, [USER, true, NOW, CONVERSATION_MEMORY_VERSION]);
  assert.equal(seen.some((call) => /reference_data\) VALUES/.test(call.sql)), false);
  assert.equal(seen.some((call) => call.sql.includes("DELETE")), false);
});

test("conversation memory off deletes every stored turn after the consent row is off", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(put({ conversationMemory: false }), env(), deps(authed(seen, async () => empty)));
  assert.equal(res.status, 200);
  const upsertAt = seen.findIndex((call) => call.sql.includes("conversation_memory_version"));
  const deleteAt = seen.findIndex((call) => call.sql.startsWith("DELETE FROM conversation_memories"));
  assert.equal(upsertAt >= 0 && upsertAt < deleteAt, true);
  assert.deepEqual(seen[deleteAt]?.params, [USER]);
  assert.deepEqual(seen[upsertAt]?.params, [USER, false, NOW, CONVERSATION_MEMORY_VERSION]);
});

test("the memory agreement stores the version the app showed, and only 2.0 counts once it is required", async () => {
  const stored = async (version: string, required: boolean): Promise<Memory> => {
    resetLimits();
    const seen: Array<Call> = [];
    const settings = required ? { ...env(), MEMORY_CONSENT_2_REQUIRED: "true" } : env();
    const res = await handle(put({ conversationMemory: true, conversationMemoryVersion: version }), settings, deps(authed(seen, async (sql) =>
      sql.startsWith("SELECT reference_data") ? { rows: [{ conversation_memory: true, conversation_memory_at: NOW, conversation_memory_version: version }], rowCount: 1 } : empty)));
    assert.equal(res.status, 200);
    assert.equal(seen.find((call) => call.sql.startsWith("INSERT") && call.sql.includes("conversation_memory_version"))?.params[3], version);
    return (await read(res)).data.conversationMemory;
  };
  const at = "2026-10-21T00:00:00Z";
  assert.deepEqual(await stored("1.1", false), { enabled: true, consentVersion: "1.1", coversSavedMemories: false, version: "1.1", at });
  assert.deepEqual(await stored("1.1", true), { enabled: false, consentVersion: "2.0", coversSavedMemories: true, version: "1.1", at });
  assert.deepEqual(await stored("2.0", true), { enabled: true, consentVersion: "2.0", coversSavedMemories: true, version: "2.0", at });

  resetLimits();
  const refused = await handle(put({ conversationMemory: true, conversationMemoryVersion: "3.0" }), env(), deps(authed([], async () => empty)));
  assert.equal(refused.status, 400);
  assert.equal(parseJson<Err>(await refused.text()).error.details?.field, "conversationMemoryVersion");
});

test("a non-boolean conversationMemory or an empty body is a validation error", async () => {
  for (const [sent, field] of [[{ conversationMemory: "yes" }, "conversationMemory"], [{}, "referenceData"], [{ conversationMemory: true, referenceData: 1 }, "referenceData"]] as const) {
    resetLimits();
    const seen: Array<Call> = [];
    const res = await handle(put(sent), env(), deps(authed(seen, async () => empty)));
    assert.equal(res.status, 400);
    assert.equal(parseJson<Err>(await res.text()).error.details?.field, field);
    assert.equal(seen.some((call) => /^(INSERT|DELETE)/.test(call.sql) && /user_consents|conversation_memories/.test(call.sql)), false);
  }
});
