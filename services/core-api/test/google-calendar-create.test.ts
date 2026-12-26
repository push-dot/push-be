import assert from "node:assert/strict";
import { test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import type { Row } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import { fakeGoogle } from "../test-support/fake-google.ts";
import { USER, parseJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-22T00:00:00Z");
const SECRET = "internal-secret";
const APPROVAL = "51515151-5151-4151-8151-515151515151";
const KEY = "61616161-6161-4161-8161-616161616161";
const MASTER = "calendar-create-master";
const CALENDAR = "https://www.googleapis.com/auth/calendar.events.owned";
const TITLE = "승인된 일정";
const STARTS = "2026-12-23T01:00:00Z";
const ENDS = "2026-12-23T02:00:00Z";

const userRow = () => ({
  id: USER,
  display_name: "Ada",
  locale: "ko",
  plan: "PRO",
  subscription_status: "NONE",
  stripe_customer_id: null,
  period_ends_at: null,
  created_at: "2026-01-01T00:00:00Z",
  is_employer: false,
  email: "ada@push.app",
  provider: "email",
  company_id: null,
  company_role: null,
  consented_terms_version: "1.4",
});

const eventRow = () => ({
  id: "71717171-7171-4171-8171-717171717171",
  user_id: USER,
  revision: 1,
  application_id: null,
  type: "CUSTOM",
  title: TITLE,
  starts_at: STARTS,
  ends_at: ENDS,
  time_zone: "UTC",
  source: "GOOGLE",
  external_id: KEY.replaceAll("-", ""),
  notes: "",
  created_at: "2026-12-22T00:00:00Z",
  updated_at: "2026-12-22T00:00:00Z",
});

const integrationRow = async (opts: { expired?: boolean; refresh?: boolean } = {}) => {
  const key = await masterKey(MASTER);
  const access = await encryptAes(key, "access-token", USER, "google");
  const refresh = opts.refresh === false ? null : await encryptAes(key, "refresh-token", USER, "google");
  return {
    user_id: USER,
    access_ciphertext: bytesToBase64(access.ciphertext),
    access_nonce: bytesToBase64(access.nonce),
    refresh_ciphertext: refresh ? bytesToBase64(refresh.ciphertext) : null,
    refresh_nonce: refresh ? bytesToBase64(refresh.nonce) : null,
    token_expires_at: opts.expired ? "2020-01-01T00:00:00Z" : null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    scopes: [CALENDAR],
  };
};

const baseQuery = (integration: Row | null) => recorder((sql, params) => {
  if (sql.includes("FROM users") && sql.includes("display_name")) {return [userRow()];}
  if (sql.includes("UPDATE approvals SET consumed_at = COALESCE")) {
    const target = parseJson<{ title?: string }>(String(params[3]));
    return target.title === TITLE ? [{ id: APPROVAL, fresh: true }] : [];
  }
  if (sql.includes("FROM google_integrations")) {return integration ? [integration] : [];}
  if (sql.includes("FROM calendar_events WHERE user_id")) {return [eventRow()];}
  if (sql.includes("record_bot_audit_event")) {return [{ id: "audit" }];}
  return null;
});

const createRequest = (body: unknown, approval: boolean, key = KEY): Request => {
  const headers = new Headers({
    "content-type": "application/json",
    "idempotency-key": key,
    "x-push-internal-secret": SECRET,
    "x-push-act-as": USER,
  });
  if (approval) {headers.set("x-push-approval", APPROVAL);}
  return new Request("https://core.example/api/v1/integrations/google/events", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
};

const callCreate = async (opts: {
  body: unknown;
  approval?: boolean;
  integration?: Row | null;
  fetch?: typeof fetch;
  query?: ReturnType<typeof baseQuery>["query"];
  key?: string;
  google?: ReturnType<typeof fakeGoogle>;
}) => {
  const google = opts.google ?? fakeGoogle();
  const base = baseQuery(opts.integration === undefined ? await integrationRow() : opts.integration);
  const res = await handle(createRequest(opts.body, opts.approval !== false, opts.key), {
    APP_ENV: "production",
    INTERNAL_API_SECRET: SECRET,
    GOOGLE_CLIENT_ID: "c",
    GOOGLE_CLIENT_SECRET: "s",
    TOKEN_ENCRYPTION_KEY: MASTER,
    GOOGLE_CALENDAR_ENABLED: "true",
  }, { query: opts.query ?? base.query, now: () => NOW, fetch: opts.fetch ?? google.fetch });
  return { res, calls: base.calls, google };
};

const validBody = () => ({ title: TITLE, startsAt: STARTS, endsAt: ENDS });

test("the Bot cannot add a Google event without an approved card", async () => {
  const { res, google } = await callCreate({ body: validBody(), approval: false });
  assert.equal(res.status, 403);
  assert.equal(parseJson<{ error: { code: string } }>(await res.text()).error.code, "APPROVAL_REQUIRED");
  assert.equal(google.requests.length, 0);
});

type SentEvent = {
  id: string;
  summary: string;
  start: { dateTime: string };
  end: { dateTime: string };
};

test("an approved card adds one event to Google and stores the synced copy", async () => {
  const { res, calls, google } = await callCreate({ body: validBody() });
  assert.equal(res.status, 201);
  const body = parseJson<{ data: { source: string; title: string; externalId: string } }>(await res.text());
  assert.equal(body.data.source, "GOOGLE");
  assert.equal(body.data.title, TITLE);
  const posts = google.requests.filter((r) => r.method === "POST" && r.url.includes("/calendar/"));
  assert.equal(posts.length, 1);
  assert.deepEqual(parseJson<SentEvent>(posts[0].body), {
    id: KEY.replaceAll("-", ""),
    summary: TITLE,
    start: { dateTime: STARTS },
    end: { dateTime: ENDS },
  });
  const insert = calls.find((c) => c.sql.includes("INSERT INTO calendar_events"));
  assert.ok(insert);
  assert.ok(insert.sql.includes("'GOOGLE'"));
  const audit = calls.find((c) => c.sql.includes("record_bot_audit_event"));
  assert.ok(audit);
  assert.equal(audit.params[1], "calendar.event.created");
});

test("the Bot sends Google the title and the time only: any other field is refused", async () => {
  for (const extra of [{ notes: "준비물 챙기기" }, { location: "서울" }, { attendees: ["a@example.com"] }]) {
    const { res, google } = await callCreate({ body: { ...validBody(), ...extra } });
    assert.notEqual(res.status, 201);
    assert.equal(google.requests.length, 0);
  }
});

test("a card for another title is refused", async () => {
  const { res, google } = await callCreate({ body: { ...validBody(), title: "다른 일정" } });
  assert.equal(res.status, 403);
  assert.equal(parseJson<{ error: { code: string } }>(await res.text()).error.code, "APPROVAL_REQUIRED");
  assert.equal(google.requests.length, 0);
});

test("the same Idempotency-Key twice adds one event", async () => {
  const integration = await integrationRow();
  const base = baseQuery(integration);
  let stored: Row | null = null;
  const query: typeof base.query = async (sql, params = []) => {
    if (sql.startsWith("INSERT INTO idempotency_keys")) {
      if (stored) {return { rows: [], rowCount: 0 };}
      stored = {
        id: String(params[0]), request_hash: String(params[4]), response_status: null,
        response_body: null, response_headers: null, created_at: NOW.toISOString(),
      };
      return { rows: [{ id: String(params[0]) }], rowCount: 1 };
    }
    if (sql.includes("FROM idempotency_keys WHERE user_id")) {
      return { rows: stored ? [stored] : [], rowCount: stored ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE idempotency_keys SET response_status")) {
      if (stored) {
        stored.response_status = typeof params[1] === "number" ? params[1] : null;
        stored.response_body = params[2] instanceof Uint8Array ? params[2] : null;
        stored.response_headers = typeof params[3] === "string" ? params[3] : null;
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("DELETE FROM idempotency_keys")) {return { rows: [], rowCount: 0 };}
    return base.query(sql, params);
  };
  const google = fakeGoogle();
  const first = await callCreate({ body: validBody(), query, google });
  const second = await callCreate({ body: validBody(), query, google });
  assert.equal(first.res.status, 201);
  assert.equal(second.res.status, 201);
  assert.deepEqual(parseJson(await second.res.text()), parseJson(await first.res.text()));
  const posts = google.requests.filter((r) => r.method === "POST" && r.url.includes("/calendar/"));
  assert.equal(posts.length, 1);
});

test("an expired access token is refreshed before the Google write", async () => {
  const google = fakeGoogle();
  let auth = "";
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/calendar/") && init?.method === "POST") {
      auth = new Headers(init.headers).get("authorization") ?? "";
    }
    return google.fetch(input, init);
  };
  const { res } = await callCreate({
    body: validBody(),
    integration: await integrationRow({ expired: true }),
    fetch: fetchImpl,
  });
  assert.equal(res.status, 201);
  assert.equal(auth, "Bearer fake-access-token");
  const token = google.requests.find((r) => r.url.includes("/token"));
  assert.ok(token);
  assert.equal(new URLSearchParams(token.body).get("grant_type"), "refresh_token");
  assert.equal(new URLSearchParams(token.body).get("refresh_token"), "refresh-token");
});

test("a revoked refresh token answers NEEDS_REAUTH and stores nothing", async () => {
  const google = fakeGoogle();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("oauth2.googleapis.com/token")) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    return google.fetch(input, init);
  };
  const { res, calls } = await callCreate({
    body: validBody(),
    integration: await integrationRow({ expired: true }),
    fetch: fetchImpl,
  });
  assert.equal(res.status, 409);
  assert.equal(parseJson<{ error: { code: string } }>(await res.text()).error.code, "NEEDS_REAUTH");
  assert.equal(google.requests.filter((r) => r.url.includes("/calendar/")).length, 0);
  assert.equal(calls.some((c) => c.sql.includes("INSERT INTO calendar_events")), false);
});

test("a repeated event id reads the existing Google event instead of adding it", async () => {
  const { googleCreateEvent } = await import("../src/routes/google-calendar.ts");
  const { ctxFor } = await import("../test-support/recorder.ts");
  const integration = await integrationRow();
  const google = fakeGoogle();
  const base = baseQuery(integration);
  const ctxForCreate = () => {
    const ctx = ctxFor({ query: base.query, fetch: google.fetch }, {
      APP_ENV: "production",
      GOOGLE_CLIENT_ID: "c",
      GOOGLE_CLIENT_SECRET: "s",
      TOKEN_ENCRYPTION_KEY: MASTER,
      GOOGLE_CALENDAR_ENABLED: "true",
    }, NOW);
    ctx.request = createRequest(validBody(), true);
    ctx.url = new URL(ctx.request.url);
    return ctx;
  };
  const first = await googleCreateEvent(ctxForCreate());
  const second = await googleCreateEvent(ctxForCreate());
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(google.requests.filter((r) => r.method === "POST" && r.url.includes("/calendar/")).length, 2);
  assert.equal(google.requests.filter((r) => r.method === "GET" && /\/events\/[0-9a-f]+$/.test(r.url)).length, 1);
  assert.equal(google.fixtures.calendar.events.filter((e) => e.id === KEY.replaceAll("-", "")).length, 1);
});

test("an answer with an unreadable time is stored with the time that was asked for", async () => {
  const google = fakeGoogle();
  const fetchImpl: typeof fetch = async (input, init) => (
    String(input instanceof Request ? input.url : input).includes("/calendar/")
      ? Response.json({ id: KEY.replaceAll("-", ""), status: "confirmed", summary: TITLE, start: { dateTime: "soon" }, end: { date: "2026-13-45" } })
      : google.fetch(input, init));
  const { res, calls } = await callCreate({ body: validBody(), fetch: fetchImpl });
  assert.equal(res.status, 201);
  const insert = calls.find((c) => c.sql.includes("INSERT INTO calendar_events"));
  const [stored] = parseJson<Array<{ starts_at: string; ends_at: string }>>(String(insert?.params[4]));
  assert.deepEqual([Date.parse(stored.starts_at), Date.parse(stored.ends_at)], [Date.parse(STARTS), Date.parse(ENDS)]);
});
