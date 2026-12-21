import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";
import { TERMS_VERSION } from "../src/routes/consents.ts";
import { readJson } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const NOW = new Date("2026-10-21T00:00:00Z");
const env = (): CoreEnv => ({ APP_ENV: "production" });
const deps = (query: Deps["query"], now = NOW): Deps => ({ query, now: () => now });

const tokenRow = (termsVersion: string | null): Row => ({
  id: USER,
  display_name: "Ada",
  locale: "ko",
  plan: "FREE",
  subscription_status: "NONE",
  created_at: NOW.toISOString(),
  token_expires_at: "2099-01-01T00:00:00Z",
  is_employer: false,
  consented_terms_version: termsVersion,
});

const authed = (termsVersion: string | null, extra?: Deps["query"]): Deps["query"] => async (sql, params = []) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("access_tokens")) {return { rows: [tokenRow(termsVersion)], rowCount: 1 };}
  if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem" }], rowCount: 1 };}
  return extra ? extra(sql, params) : { rows: [], rowCount: 0 };
};

const get = (path: string): Request => new Request("https://core.example" + path, {
  headers: { authorization: "Bearer t" },
});

const putTerms = (body: unknown): Request => new Request("https://core.example/api/v1/me/consents/terms", {
  method: "PUT",
  headers: { authorization: "Bearer t", "content-type": "application/json" },
  body: JSON.stringify(body),
});

const errorCode = async (res: Response): Promise<string | undefined> => {
  const body = await readJson<{ error?: { code?: string } }>(res);
  return body.error?.code;
};

type TermsRow = Row & {
  reference_data: boolean;
  updated_at: string;
  terms_version: string | null;
  age14_at: string | null;
  service_terms_at: string | null;
  privacy_at: string | null;
  marketing: boolean;
  marketing_at: string | null;
};

/** A tiny user_consents double: the terms upsert/replace and the history copy run against it. */
const termsStore = (initial: TermsRow | null) => {
  let row = initial;
  const history: Array<string | null> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("access_tokens")) {
      const version = row?.terms_version !== null && row?.terms_version !== undefined && row.age14_at !== null ? row.terms_version : null;
      return { rows: [tokenRow(version)], rowCount: 1 };
    }
    if (sql.includes("user_consent_history")) {
      history.push(row?.terms_version ?? null);
      row = {
        reference_data: row?.reference_data ?? false,
        updated_at: String(params[1]),
        terms_version: String(params[2]),
        age14_at: String(params[1]),
        service_terms_at: String(params[1]),
        privacy_at: String(params[1]),
        marketing: row?.marketing ?? false,
        marketing_at: row?.marketing_at ?? null,
      };
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("INSERT INTO user_consents")) {
      if (params[2] === true) {
        row = {
          reference_data: row?.reference_data ?? false,
          updated_at: String(params[1]),
          terms_version: String(params[3]),
          age14_at: String(params[1]),
          service_terms_at: String(params[1]),
          privacy_at: String(params[1]),
          marketing: params[4] === true ? params[5] === true : row?.marketing ?? false,
          marketing_at: params[4] === true ? String(params[1]) : row?.marketing_at ?? null,
        };
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("FROM user_consents")) {
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem" }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  };
  return { query, history, row: () => row };
};

const agreed = (version: string): TermsRow => ({
  reference_data: false,
  updated_at: NOW.toISOString(),
  terms_version: version,
  age14_at: NOW.toISOString(),
  service_terms_at: NOW.toISOString(),
  privacy_at: NOW.toISOString(),
  marketing: false,
  marketing_at: null,
});

test("a user without terms is blocked on a normal route but can read consents and accept terms", async () => {
  resetLimits();
  const blocked = await handle(get("/api/v1/applications"), env(), deps(authed(null)));
  assert.equal(blocked.status, 403);
  assert.equal(await errorCode(blocked), "TERMS_REQUIRED");

  resetLimits();
  const consents = await handle(get("/api/v1/me/consents"), env(), deps(authed(null)));
  assert.equal(consents.status, 200);
  const consentsBody = await readJson<{ data: { terms: { termsValid: boolean } } }>(consents);
  assert.equal(consentsBody.data.terms.termsValid, false);

  resetLimits();
  const store = termsStore(null);
  const accepted = await handle(putTerms({ age14: true, serviceTerms: true, privacy: true }), env(), deps(store.query));
  assert.equal(accepted.status, 200);
  const acceptedBody = await readJson<{ data: { terms: { version: string | null; termsValid: boolean } } }>(accepted);
  assert.equal(acceptedBody.data.terms.version, TERMS_VERSION);
  assert.equal(acceptedBody.data.terms.termsValid, true);
  assert.equal(store.row()?.terms_version, "1.3");
});

test("a user with terms passes a normal route", async () => {
  resetLimits();
  const res = await handle(get("/api/v1/applications"), env(), deps(authed(TERMS_VERSION)));
  assert.equal(res.status, 200);
});

const deleteQuery: Deps["query"] = async (sql) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("r.login_at")) {return { rows: [{ login_at: NOW.toISOString() }], rowCount: 1 };}
  if (sql.includes("access_tokens")) {return { rows: [tokenRow(null)], rowCount: 1 };}
  return { rows: [], rowCount: 0 };
};

test("DELETE /me is allowed before terms", async () => {
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1/me", {
    method: "DELETE",
    headers: { authorization: "Bearer t" },
  }), env(), deps(deleteQuery));
  assert.equal(res.status, 204);
});

test("an internal act-as call is not gated by terms", async () => {
  resetLimits();
  const secret = "internal-secret";
  const query: Deps["query"] = async (sql) => {
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("FROM users") && sql.includes("display_name")) {
      return {
        rows: [{
          id: USER, display_name: "Ada", locale: "ko", plan: "FREE", subscription_status: "NONE",
          stripe_customer_id: null, period_ends_at: null, created_at: NOW.toISOString(),
          is_employer: false, email: "", provider: "email", company_id: null, company_role: null,
        }],
        rowCount: 1,
      };
    }
    if (sql.includes("count(*)")) {return { rows: [{ total: 0 }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  };
  const res = await handle(new Request("https://core.example/api/v1/me/bookmarks", {
    headers: { "x-push-internal-secret": secret, "x-push-act-as": USER },
  }), { APP_ENV: "production", INTERNAL_API_SECRET: secret }, deps(query));
  assert.equal(res.status, 200);
});

test("terms 1.1 passes before 2027-01-20 KST and is TERMS_REQUIRED at the boundary", async () => {
  const before = new Date("2027-01-19T14:59:59Z");
  const at = new Date("2027-01-19T15:00:00Z");

  resetLimits();
  const ok = await handle(get("/api/v1/applications"), env(), deps(authed("1.1"), before));
  assert.equal(ok.status, 200);

  resetLimits();
  const expired = await handle(get("/api/v1/applications"), env(), deps(authed("1.1"), at));
  assert.equal(expired.status, 403);
  assert.equal(await errorCode(expired), "TERMS_REQUIRED");
});

test("accepting 1.3 after the boundary passes again and archives the 1.1 agreement", async () => {
  const at = new Date("2027-01-19T15:00:00Z");
  const store = termsStore(agreed("1.1"));

  resetLimits();
  const expired = await handle(get("/api/v1/applications"), env(), deps(store.query, at));
  assert.equal(expired.status, 403);

  resetLimits();
  const accepted = await handle(putTerms({
    age14: true, serviceTerms: true, privacy: true, termsVersion: "1.3",
  }), env(), deps(store.query, at));
  assert.equal(accepted.status, 200);
  assert.deepEqual(store.history, ["1.1"]);
  assert.equal(store.row()?.terms_version, "1.3");

  resetLimits();
  const passes = await handle(get("/api/v1/applications"), env(), deps(store.query, at));
  assert.equal(passes.status, 200);
});