import assert from "node:assert/strict";
import { test } from "node:test";

import { USER, postJson, recorder } from "../test-support/recorder.ts";

const parseJson = <T>(text: string): T => {
  const value: T = JSON.parse(text);
  return value;
};

const NOW = new Date("2026-10-21T00:00:00Z");
const ENV = { APP_ENV: "production" };

test("google sync fetches gmail in parallel batches and writes every row in one statement", async () => {
  const { handle } = await import("../src/handler.ts");
  const { bytesToBase64, encryptAes, masterKey } = await import("../src/crypto.ts");
  const master = "parity-master-key";
  const sealed = await encryptAes(await masterKey(master), "access-token", USER, "google");
  const ids = Array.from({ length: 25 }, (_, i) => "m" + i);
  let inFlight = 0;
  let peak = 0;
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/messages?")) {return Response.json({ messages: ids.map((id) => ({ id })), historyId: "9" });}
    if (url.includes("/messages/")) {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => { setTimeout(resolve, 1); });
      inFlight -= 1;
      const id = decodeURIComponent(url.split("/messages/")[1].split("?")[0]);
      return Response.json({ id, threadId: "t", snippet: "s", internalDate: "1761100000000", payload: { headers: [] } });
    }
    if (url.includes("/calendar/")) {
      return Response.json({ nextSyncToken: "s2", items: [
        { id: "e1", status: "confirmed", summary: "call", start: { dateTime: "2026-11-05T02:00:00Z" }, end: { dateTime: "2026-11-05T03:00:00Z" } },
        { id: "e2", status: "cancelled" },
      ] });
    }
    return new Response("{}", { status: 404 });
  };
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM google_integrations")) {
      return [{
        user_id: USER, access_ciphertext: bytesToBase64(sealed.ciphertext), access_nonce: bytesToBase64(sealed.nonce),
        refresh_ciphertext: null, refresh_nonce: null, token_expires_at: null, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z",
        scopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/calendar.events.owned"],
      }];
    }
    return null;
  });
  const res = await handle(new Request("https://core.example/api/v1/integrations/google/sync", {
    method: "POST", headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-000000000002" },
  }), { ...ENV, GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s", TOKEN_ENCRYPTION_KEY: master, GOOGLE_GMAIL_BETA_ENABLED: "true" }, { query, now: () => NOW, fetch: fetchImpl });
  assert.equal(res.status, 202);
  assert.ok(peak > 1 && peak <= 10, `peak concurrency ${peak}`);
  const writes = calls.filter((c) => c.sql.includes("INSERT INTO google_messages"));
  assert.equal(writes.length, 1);
  assert.deepEqual(parseJson<Array<{ external_id: string }>>(String(writes[0].params[2])).map((m) => m.external_id), ids);
  assert.equal(writes[0].params[3], true);
  assert.deepEqual(parseJson<Array<{ external_id: string }>>(String(writes[0].params[4])).map((e) => e.external_id), ["e1"]);
});

const syncWith = async (opts: { pages: Record<string, { count: number; next?: string }>; scopes: Array<string>; body?: string; key: string }) => {
  const { handle } = await import("../src/handler.ts");
  const { bytesToBase64, encryptAes, masterKey } = await import("../src/crypto.ts");
  const master = "parity-master-key";
  const sealed = await encryptAes(await masterKey(master), "access-token", USER, "google");
  const urls: Array<string> = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/messages?")) {
      const token = new URL(url).searchParams.get("pageToken") ?? "";
      const size = Number(new URL(url).searchParams.get("maxResults"));
      const page = opts.pages[token];
      const ids = Array.from({ length: Math.min(page.count, size) }, (_, i) => ({ id: (token || "first") + "-" + i }));
      return Response.json(page.next ? { messages: ids, nextPageToken: page.next } : { messages: ids });
    }
    if (url.includes("/messages/")) {return Response.json({ id: "m", threadId: "t", snippet: "s", internalDate: "1761100000000", payload: { headers: [] } });}
    if (url.includes("/calendar/")) {return Response.json({ nextSyncToken: "s2", items: [] });}
    return new Response("{}", { status: 404 });
  };
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM google_integrations")) {
      return [{
        user_id: USER, access_ciphertext: bytesToBase64(sealed.ciphertext), access_nonce: bytesToBase64(sealed.nonce),
        refresh_ciphertext: null, refresh_nonce: null, token_expires_at: null, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z",
        calendar_sync_token: "s1", scopes: opts.scopes,
      }];
    }
    return null;
  });
  const env = { ...ENV, GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "test-client-secret", TOKEN_ENCRYPTION_KEY: master, GOOGLE_GMAIL_BETA_ENABLED: "true" };
  const init: RequestInit = { method: "POST", headers: { authorization: "Bearer t", "idempotency-key": opts.key } };
  if (opts.body !== undefined) {init.body = opts.body;}
  const res = await handle(new Request("https://core.example/api/v1/integrations/google/sync", init), env, { query, now: () => NOW, fetch: fetchImpl });
  const body = parseJson<{ data: { result: { value: { messages: number; hasMore?: boolean; gmailPageToken?: string } } } }>(await res.text());
  return { status: res.status, urls, calls, value: body.data.result.value };
};

const GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
const CALENDAR = "https://www.googleapis.com/auth/calendar.events.owned";

test("google sync reads gmail pages until the subrequest budget, then hands back the next page token", async () => {
  const out = await syncWith({
    pages: { "": { count: 25, next: "p2" }, p2: { count: 25, next: "p3" }, p3: { count: 25, next: "p4" } },
    scopes: [GMAIL, CALENDAR], key: "00000000-0000-4000-8000-000000000012",
  });
  assert.equal(out.status, 202);
  assert.ok(out.urls.length <= 40, `subrequests ${out.urls.length}`);
  assert.equal(out.urls.filter((u) => u.includes("/calendar/")).length, 1);
  assert.equal(out.urls.filter((u) => u.includes("/messages?")).length, 2);
  assert.equal(out.value.messages, out.urls.filter((u) => u.includes("/messages/")).length);
  assert.equal(out.value.hasMore, true);
  assert.equal(out.value.gmailPageToken, "p3");
});

test("google sync continuation takes the page token from the body and skips the calendar", async () => {
  const out = await syncWith({
    pages: { p3: { count: 25, next: "p4" }, p4: { count: 3 } },
    scopes: [GMAIL, CALENDAR], body: JSON.stringify({ gmailPageToken: "p3" }), key: "00000000-0000-4000-8000-000000000013",
  });
  assert.equal(out.status, 202);
  assert.equal(out.urls.filter((u) => u.includes("/calendar/")).length, 0);
  assert.match(out.urls[0], /maxResults=25&pageToken=p3$/);
  assert.equal(out.value.messages, 28);
  assert.equal(out.value.hasMore, undefined);
  assert.equal(out.value.gmailPageToken, undefined);
  const saved = out.calls.find((c) => c.sql.includes("INSERT INTO google_integrations") || c.sql.includes("UPDATE google_integrations"));
  assert.ok(saved, "integration row written");
  const write = out.calls.find((c) => c.sql.includes("INSERT INTO google_messages"));
  assert.equal(write?.params[3], false, "the stored calendar is left as it was");
});

test("google sync on the last gmail page reports no more pages", async () => {
  const out = await syncWith({ pages: { "": { count: 4 } }, scopes: [GMAIL], key: "00000000-0000-4000-8000-000000000014" });
  assert.equal(out.status, 202);
  assert.equal(out.value.messages, 4);
  assert.equal(out.value.hasMore, undefined);
});

test("google sync rejects an unknown body field", async () => {
  const { handle } = await import("../src/handler.ts");
  const { query } = recorder(() => null);
  const res = await handle(new Request("https://core.example/api/v1/integrations/google/sync", {
    method: "POST", headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-000000000015" }, body: JSON.stringify({ pageToken: "x" }),
  }), { ...ENV, GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s", TOKEN_ENCRYPTION_KEY: "k" }, { query, now: () => NOW, fetch: async () => new Response("{}") });
  assert.equal(res.status, 400);
});

const invalidGrantFetch: typeof fetch = async (input) => {
  const url = String(input);
  if (url.includes("oauth2.googleapis.com/token")) {return Response.json({ error: "invalid_grant" }, { status: 400 });}
  return new Response("{}", { status: 404 });
};

test("an invalid_grant refresh marks the integration as needing reauthorization, not a retry", async () => {
  const { handle } = await import("../src/handler.ts");
  const { bytesToBase64, encryptAes, masterKey } = await import("../src/crypto.ts");
  const master = "reauth-master-key";
  const key = await masterKey(master);
  const access = await encryptAes(key, "access-token", USER, "google");
  const refresh = await encryptAes(key, "refresh-token", USER, "google");
  const integrationRow = (needsReauth: boolean) => ({
    user_id: USER, access_ciphertext: bytesToBase64(access.ciphertext), access_nonce: bytesToBase64(access.nonce),
    refresh_ciphertext: bytesToBase64(refresh.ciphertext), refresh_nonce: bytesToBase64(refresh.nonce),
    token_expires_at: "2026-01-01T00:00:00Z", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    scopes: [GMAIL, CALENDAR], needs_reauth: needsReauth,
  });
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM google_integrations")) {return [integrationRow(false)];}
    return null;
  });
  const env = { ...ENV, GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "test-client-secret", TOKEN_ENCRYPTION_KEY: master, GOOGLE_GMAIL_BETA_ENABLED: "true" };
  const res = await handle(new Request("https://core.example/api/v1/integrations/google/sync", {
    method: "POST", headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-0000000000aa" },
  }), env, { query, now: () => NOW, fetch: invalidGrantFetch });
  assert.equal(res.status, 502);
  assert.ok(calls.some((c) => c.sql.includes("UPDATE google_integrations SET needs_reauth = true")), "marked for reauthorization");
  const failed = calls.find((c) => c.sql.includes("UPDATE operations SET status = 'FAILED'"));
  assert.ok(failed);
  assert.match(String(failed.params[1]), /NEEDS_REAUTH/);

  const statusQuery = recorder((sql) => (sql.includes("FROM google_integrations") ? [integrationRow(true)] : null)).query;
  const status = await handle(new Request("https://core.example/api/v1/integrations/google", {
    headers: { authorization: "Bearer t" },
  }), env, { query: statusQuery, now: () => NOW, fetch: invalidGrantFetch });
  const body = parseJson<{ data: { connected: boolean; needsReauth: boolean; gmailStatus: string; calendarStatus: string } }>(await status.text());
  assert.equal(body.data.connected, false);
  assert.equal(body.data.needsReauth, true);
  assert.equal(body.data.gmailStatus, "NEEDS_REAUTH");
  assert.equal(body.data.calendarStatus, "NEEDS_REAUTH");
});

test("google connect asks for gmail only while the gmail beta flag is on (D5)", async () => {
  const { googleConnect } = await import("../src/routes/google-account.ts");
  const { masterKey } = await import("../src/crypto.ts");
  const { ctxFor } = await import("../test-support/recorder.ts");
  const master = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
  await masterKey(master);
  const off = { ...ENV, GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s", TOKEN_ENCRYPTION_KEY: master, GOOGLE_CALENDAR_ENABLED: "true" };
  const on = { ...off, GOOGLE_GMAIL_BETA_ENABLED: "true" };
  const scopeOf = async (env: typeof off): Promise<string> => {
    const { query } = recorder();
    const ctx = ctxFor({ query }, env, NOW);
    ctx.request = new Request("https://core.example/api/v1/integrations/google/connect", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ codeChallenge: "x".repeat(43), codeChallengeMethod: "S256", redirectUri: "push://integrations/google/callback" }),
    });
    ctx.url = new URL(ctx.request.url);
    const body = parseJson<{ data: { authorizationUrl: string } }>(await (await googleConnect(ctx)).text());
    return new URL(body.data.authorizationUrl).searchParams.get("scope") ?? "";
  };
  assert.equal((await scopeOf(off)).includes("gmail"), false);
  assert.equal(await scopeOf(off), "https://www.googleapis.com/auth/calendar.events.owned");
  assert.equal((await scopeOf(on)).includes("gmail.readonly"), true);
});

const statusReq = () => new Request("https://core.example/api/v1/integrations/google", { headers: { authorization: "Bearer t" } });

test("google connect is refused and hidden until GOOGLE_CALENDAR_ENABLED is on", async () => {
  const env = { ...ENV, GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "test-client-secret", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") };
  const { calls, query } = recorder();
  const { handle } = await import("../src/handler.ts");
  const deps = { query, now: () => NOW, fetch: async () => { throw new Error("no call to Google"); } };
  const connect = await handle(postJson("/api/v1/integrations/google/connect",
    { codeChallenge: "x", codeChallengeMethod: "S256", redirectUri: "push://integrations/google/callback" }, crypto.randomUUID()), env, deps);
  assert.equal(connect.status, 403);
  assert.match(await connect.text(), /FEATURE_DISABLED/);
  assert.equal(calls.some((c) => c.sql.includes("oauth_states")), false);
  assert.match(await (await handle(statusReq(), env, deps)).text(), /"enabled": ?false/);
  assert.match(await (await handle(statusReq(), { ...env, GOOGLE_CALENDAR_ENABLED: "true" }, deps)).text(), /"enabled": ?true/);
});

const calendarOnly = async (answer: (url: string, init?: RequestInit) => Response, path: string, init: { method?: string; body?: string; breakSql?: string } = {}) => {
  const { handle } = await import("../src/handler.ts");
  const { bytesToBase64, encryptAes, masterKey } = await import("../src/crypto.ts");
  const master = "failure-master-key";
  const sealed = await encryptAes(await masterKey(master), "access-token", USER, "google");
  const stored = recorder((sql) => {
    if (sql.includes("FROM google_integrations")) {
      return [{
        user_id: USER, access_ciphertext: bytesToBase64(sealed.ciphertext), access_nonce: bytesToBase64(sealed.nonce),
        refresh_ciphertext: null, refresh_nonce: null, token_expires_at: null, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z",
        scopes: [GMAIL, CALENDAR],
      }];
    }
    if (sql.includes("FROM google_messages")) {return [{ id: USER, external_id: "m1" }];}
    return null;
  });
  const query: typeof stored.query = async (sql, params) => {
    if (init.breakSql && sql.includes(init.breakSql)) {throw new Error("database down");}
    return stored.query(sql, params);
  };
  const env = {
    ...ENV, GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "test-client-secret", TOKEN_ENCRYPTION_KEY: master,
    GOOGLE_GMAIL_BETA_ENABLED: "true", GOOGLE_CALENDAR_ENABLED: "true",
  };
  const res = await handle(new Request("https://core.example/api/v1/integrations/google" + path, {
    method: init.method ?? "GET", body: init.body,
    headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
  }), env, { query, now: () => NOW, fetch: async (input, options) => answer(String(input), options) });
  return { status: res.status, text: await res.text(), calls: stored.calls };
};

test("a google sync that cannot save its rows is a failure, not a success", async () => {
  const out = await calendarOnly((url) => Response.json(url.includes("/calendar/")
    ? { nextSyncToken: "s2", items: [{ id: "e1", status: "confirmed", summary: "call", start: { dateTime: "2026-11-05T02:00:00Z" }, end: { dateTime: "2026-11-05T03:00:00Z" } }] }
    : { messages: [] }), "/sync", { method: "POST", breakSql: "calendar_events" });
  assert.equal(out.status, 502);
  assert.ok(out.calls.some((c) => c.sql.includes("UPDATE operations SET status = 'FAILED'")));
  assert.equal(out.calls.some((c) => c.sql.includes("status = 'SUCCEEDED'")), false);
});

test("a calendar event Google did not add is an error and stores nothing", async () => {
  const body = JSON.stringify({ title: "면접", startsAt: "2026-11-05T02:00:00Z", endsAt: "2026-11-05T03:00:00Z" });
  for (const answer of [
    () => new Response("{}", { status: 500 }),
    // "Already there", but the existing event cannot be read back.
    (_url: string, init?: RequestInit) => new Response("{}", { status: init?.method === "POST" ? 409 : 500 }),
  ]) {
    const out = await calendarOnly(answer, "/events", { method: "POST", body });
    assert.equal(out.status, 502, out.text);
    assert.equal(out.calls.some((c) => c.sql.includes("calendar_events")), false);
  }
});

test("an HTML-only mail is read as its text", async () => {
  const html = "<style>p{color:red}</style><p>면접 <b>안내</b></p><script>track()</script>";
  const out = await calendarOnly(() => Response.json({
    payload: { mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: Buffer.from(html).toString("base64url") } }] },
  }), "/messages/" + USER);
  assert.equal(out.status, 200, out.text);
  assert.equal(parseJson<{ data: { body: string } }>(out.text).data.body, "면접 안내");
});
