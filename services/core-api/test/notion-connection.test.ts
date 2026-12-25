import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { bytesToBase64, masterKey } from "../src/crypto.ts";
import { HttpError } from "../src/http.ts";
import { handle } from "../src/handler.ts";
import { revokeNotion } from "../src/oauth-revocations.ts";
import type { CoreEnv } from "../src/handler.ts";
import { notionFetch } from "../src/routes/notion-client.ts";
import { open, seal } from "../src/token-seal.ts";
import { USER, ctxFor, parseJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-22T00:00:00Z");
const MASTER = "notion-master-key";
const PAGE = "01234567-89ab-cdef-0123-456789abcdef";
const PAGE_COMPACT = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba98-7654-3210-fedc-ba9876543210";
const TOKEN_URL = "https://api.notion.com/v1/oauth/token";

const env = (extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "production",
  NOTION_ENABLED: "true",
  NOTION_CLIENT_ID: "notion-client",
  NOTION_CLIENT_SECRET: "notion-secret",
  TOKEN_ENCRYPTION_KEY: MASTER,
  ...extra,
});

const sealed = async (text: string) => seal(await masterKey(MASTER), text, USER, "notion");

const connectionRow = async (opts: { needsReauth?: boolean; refresh?: boolean } = {}) => {
  const access = await sealed("access-token");
  const refresh = opts.refresh === false ? null : await sealed("refresh-token");
  return {
    access_ciphertext: access.ct,
    access_nonce: access.nonce,
    refresh_ciphertext: refresh?.ct ?? null,
    refresh_nonce: refresh?.nonce ?? null,
    needs_reauth: opts.needsReauth === true,
  };
};

type Call = { method: string; url: string; path: string; body: string; headers: Headers };

const notionFake = (answer: (call: Call) => Response | Promise<Response>) => {
  const calls: Array<Call> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const call: Call = {
      method: (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase(),
      url: url.href,
      path: url.pathname,
      body: typeof init?.body === "string" ? init.body : "",
      headers: new Headers(init?.headers),
    };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch: fetchImpl };
};

const request = (path: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
  const headers = new Headers({ authorization: "Bearer t", ...opts.headers });
  if (opts.body !== undefined) {headers.set("content-type", "application/json");}
  if (opts.method === "POST") {headers.set("idempotency-key", "00000000-0000-4000-8000-0000000000f2");}
  return new Request("https://core.example/api/v1" + path, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
};

const call = (
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    env?: Partial<CoreEnv>;
    query?: ReturnType<typeof recorder>["query"];
    fetch?: typeof fetch;
  } = {},
) => handle(request(path, opts), env(opts.env), { query: opts.query ?? recorder().query, now: () => NOW, fetch: opts.fetch });

test("notionFetch allows only the documented reads and search", async () => {
  const fake = notionFake(() => Response.json({ ok: true }));
  const ctx = ctxFor({ query: recorder().query, fetch: fake.fetch }, env(), NOW);
  const connection = await connectionRow();
  const res = await notionFetch(ctx, connection, "GET", `/blocks/${PAGE}/children?page_size=100`);
  assert.equal(res.status, 200);
  await assert.rejects(() => notionFetch(ctx, connection, "POST", `/pages/${PAGE}`), /not allowed/);
  await assert.rejects(() => notionFetch(ctx, connection, "GET", "/search"), /not allowed/);
  await assert.rejects(() => notionFetch(ctx, connection, "GET", `/pages/${PAGE}/properties`), /not allowed/);
  assert.equal(fake.calls.length, 1);
});

test("a 401 refreshes both tokens and repeats the read once", async () => {
  const connection = await connectionRow();
  const fake = notionFake((call) => {
    if (call.url === TOKEN_URL) {
      return Response.json({ access_token: "new-access", refresh_token: "new-refresh" });
    }
    if (call.headers.get("authorization") === "Bearer access-token") {return new Response("{}", { status: 401 });}
    return Response.json({ id: PAGE });
  });
  const ctx = ctxFor({ query: recorder().query, fetch: fake.fetch }, env(), NOW);
  const res = await notionFetch(ctx, connection, "GET", `/pages/${PAGE}`);
  assert.equal(res.status, 200);
  const tokenCall = fake.calls.find((call) => call.url === TOKEN_URL);
  assert.ok(tokenCall);
  assert.deepEqual(JSON.parse(tokenCall.body), { grant_type: "refresh_token", refresh_token: "refresh-token" });
  assert.equal(
    tokenCall.headers.get("authorization"),
    "Basic " + bytesToBase64(new TextEncoder().encode("notion-client:notion-secret")),
  );
  const apiCalls = fake.calls.filter((call) => call.path === `/v1/pages/${PAGE}`);
  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[1].headers.get("authorization"), "Bearer new-access");
  assert.equal(connection.access_ciphertext !== undefined, true);
});

test("a rejected refresh adopts the tokens a concurrent call stored", async () => {
  const connection = await connectionRow();
  const storedAccess = await sealed("new-access");
  const storedRefresh = await sealed("new-refresh");
  const stored = {
    access_ciphertext: storedAccess.ct,
    access_nonce: storedAccess.nonce,
    refresh_ciphertext: storedRefresh.ct,
    refresh_nonce: storedRefresh.nonce,
    needs_reauth: false,
  };
  const fake = notionFake((call) => {
    if (call.url === TOKEN_URL) {return Response.json({ error: "invalid_grant" }, { status: 400 });}
    if (call.headers.get("authorization") === "Bearer new-access") {return Response.json({ id: PAGE });}
    return new Response("{}", { status: 401 });
  });
  const { calls, query } = recorder((sql) => (sql.includes("FROM notion_connections") ? [stored] : null));
  const ctx = ctxFor({ query, fetch: fake.fetch }, env(), NOW);
  const res = await notionFetch(ctx, connection, "GET", `/pages/${PAGE}`);
  assert.equal(res.status, 200);
  const apiCalls = fake.calls.filter((call) => call.path === `/v1/pages/${PAGE}`);
  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[1].headers.get("authorization"), "Bearer new-access");
  assert.equal(calls.some((call) => call.sql.includes("UPDATE notion_connections")), false);
  assert.equal(connection.access_ciphertext, stored.access_ciphertext);
});

test("a rejected refresh marks needs_reauth and answers 409", async () => {
  const connection = await connectionRow();
  const fake = notionFake((call) => {
    if (call.url === TOKEN_URL) {return Response.json({ error: "invalid_grant" }, { status: 400 });}
    return new Response("{}", { status: 401 });
  });
  const { calls, query } = recorder((sql) => (sql.includes("FROM notion_connections") ? [connection] : null));
  const ctx = ctxFor({ query, fetch: fake.fetch }, env(), NOW);
  await assert.rejects(
    () => notionFetch(ctx, connection, "GET", `/pages/${PAGE}`),
    (error: unknown) => error instanceof HttpError && error.code === "NOTION_RECONNECT_REQUIRED",
  );
  const marked = calls.find((call) => call.sql.includes("UPDATE notion_connections SET needs_reauth = true"));
  assert.ok(marked);
  assert.match(marked.sql, /AND access_ciphertext = decode\(\$2, 'base64'\)/);
  assert.deepEqual(marked.params, [USER, connection.access_ciphertext]);
});

test("a refresh 5xx is a provider error and changes nothing", async () => {
  const connection = await connectionRow();
  const fake = notionFake((call) => {
    if (call.url === TOKEN_URL) {return new Response("{}", { status: 503 });}
    return new Response("{}", { status: 401 });
  });
  const { calls, query } = recorder();
  const ctx = ctxFor({ query, fetch: fake.fetch }, env(), NOW);
  await assert.rejects(
    () => notionFetch(ctx, connection, "GET", `/pages/${PAGE}`),
    (error: unknown) => error instanceof HttpError && error.code === "PROVIDER_ERROR",
  );
  assert.equal(calls.some((call) => call.sql.includes("needs_reauth")), false);
});

test("a connection already marked needs_reauth never calls Notion", async () => {
  const connection = await connectionRow({ needsReauth: true });
  const fake = notionFake(() => Response.json({}));
  const ctx = ctxFor({ query: recorder().query, fetch: fake.fetch }, env(), NOW);
  await assert.rejects(
    () => notionFetch(ctx, connection, "GET", `/pages/${PAGE}`),
    (error: unknown) => error instanceof HttpError && error.code === "NOTION_RECONNECT_REQUIRED",
  );
  assert.equal(fake.calls.length, 0);
});

test("status is enabled, connected and sorted when the connection is healthy", async () => {
  const connection = await connectionRow();
  const { query } = recorder((sql) => {
    if (sql.includes("FROM notion_connections")) {return [connection];}
    if (sql.includes("FROM notion_page_selections")) {
      return [{ page_id: OTHER }, { page_id: PAGE }];
    }
    return null;
  });
  const res = await call("/integrations/notion", { query });
  assert.equal(res.status, 200);
  const body = parseJson<{ data: { enabled: boolean; connected: boolean; needsReauth: boolean; pageIds: Array<string> } }>(await res.text());
  assert.deepEqual(body.data, { enabled: true, connected: true, needsReauth: false, pageIds: [PAGE, OTHER], consentRequired: false, consentVersion: "1.0" });
});

test("status is never 403 and reports a reconnect", async () => {
  const connection = await connectionRow({ needsReauth: true });
  const { query } = recorder((sql) => (sql.includes("FROM notion_connections") ? [connection] : null));
  const res = await call("/integrations/notion", { query });
  assert.equal(res.status, 200);
  const body = parseJson<{ data: { enabled: boolean; connected: boolean; needsReauth: boolean; pageIds: Array<string> } }>(await res.text());
  assert.deepEqual(body.data, { enabled: true, connected: false, needsReauth: true, pageIds: [], consentRequired: false, consentVersion: "1.0" });

  const off = await call("/integrations/notion", { env: { NOTION_ENABLED: "false" }, query });
  assert.equal(off.status, 200);
  const offBody = parseJson<{ data: { enabled: boolean; connected: boolean; needsReauth: boolean; pageIds: Array<string> } }>(await off.text());
  assert.deepEqual(offBody.data, { enabled: false, connected: false, needsReauth: false, pageIds: [], consentRequired: false, consentVersion: "1.0" });
});

const searchConnection = async () => {
  const connection = await connectionRow();
  return recorder((sql) => {
    if (sql.includes("FROM notion_connections")) {return [connection];}
    if (sql.includes("FROM notion_page_selections")) {return [{ page_id: PAGE }];}
    if (sql.includes("FROM sources")) {return [{ id: "source-1", external_id: PAGE }];}
    return null;
  });
};

type PageExtra = { object?: string; in_trash?: boolean };
type BlockExtra = { id?: string; has_children?: boolean };

const pageResult = (id: string, title: string, extra: PageExtra = {}) => ({
  object: "page",
  id,
  url: `https://notion.so/${id}`,
  last_edited_time: "2026-12-22T00:00:00Z",
  properties: { Name: { type: "title", title: title ? [{ plain_text: title }] : [] } },
  ...extra,
});

test("search returns an empty list", async () => {
  const { query } = await searchConnection();
  const fake = notionFake(() => Response.json({ results: [], has_more: false }));
  const res = await call("/integrations/notion/search", { query, fetch: fake.fetch });
  assert.equal(res.status, 200);
  const body = parseJson<{ data: Array<unknown>; page: { nextCursor: string | null; hasMore: boolean } }>(await res.text());
  assert.deepEqual(body.data, []);
  assert.deepEqual(body.page, { nextCursor: null, hasMore: false });
});

test("search falls back to Untitled in the request language", async () => {
  const { query } = await searchConnection();
  const fake = notionFake(() => Response.json({ results: [pageResult(PAGE, "")], has_more: false }));
  for (const [lang, title] of [["ko", "제목 없음"], ["en", "Untitled"]] as const) {
    const res = await call("/integrations/notion/search", {
      query,
      fetch: fake.fetch,
      headers: { "accept-language": lang },
    });
    const body = parseJson<{ data: Array<{ title: string; untitled: boolean }> }>(await res.text());
    assert.equal(body.data[0].title, title);
    assert.equal(body.data[0].untitled, true);
  }
});

test("search passes the cursor through and skips non-page and trashed results", async () => {
  const { query } = await searchConnection();
  const cursor = "11111111-1111-4111-8111-111111111111";
  const fake = notionFake((call) => {
    const sent = JSON.parse(call.body);
    assert.equal(sent.start_cursor, cursor);
    assert.equal(sent.page_size, 50);
    return Response.json({
      results: [
        pageResult(PAGE, "포트폴리오"),
        pageResult(OTHER, "", { object: "database" }),
        pageResult("22222222-2222-4222-8222-222222222222", "휴지통", { in_trash: true }),
      ],
      has_more: true,
      next_cursor: cursor,
    });
  });
  const res = await call(`/integrations/notion/search?cursor=${cursor}`, { query, fetch: fake.fetch });
  assert.equal(res.status, 200);
  const body = parseJson<{
    data: Array<{ id: string; title: string; picked: boolean; sourceId: string | null }>;
    page: { nextCursor: string | null; hasMore: boolean };
  }>(await res.text());
  assert.deepEqual(body.data, [{
    id: PAGE,
    title: "포트폴리오",
    untitled: false,
    url: `https://notion.so/${PAGE}`,
    lastEditedAt: "2026-12-22T00:00:00Z",
    picked: true,
    sourceId: "source-1",
  }]);
  assert.deepEqual(body.page, { nextCursor: cursor, hasMore: true });
});

test("search rejects a long query and a non-uuid cursor", async () => {
  const { query } = await searchConnection();
  const long = await call(`/integrations/notion/search?q=${"x".repeat(201)}`, { query });
  assert.equal(long.status, 400);
  assert.equal(parseJson<{ error: { details: { field: string } } }>(await long.text()).error.details.field, "q");
  const bad = await call("/integrations/notion/search?cursor=nope", { query });
  assert.equal(bad.status, 400);
  assert.equal(parseJson<{ error: { details: { field: string } } }>(await bad.text()).error.details.field, "cursor");
});

const block = (type: string, text: string, extra: BlockExtra = {}) => ({
  type,
  [type]: type === "table_row"
    ? { cells: text.split("|").map((cell) => [{ plain_text: cell }]) }
    : { rich_text: text ? [{ plain_text: text }] : [] },
  ...extra,
});

const importHarness = async (fake: ReturnType<typeof notionFake>, texts: { title: string; body: string }) => {
  const connection = await connectionRow();
  const inserts: Array<Array<unknown>> = [];
  const ragDeletes: Array<Array<unknown>> = [];
  const { calls, query } = recorder((sql, params) => {
    if (sql.includes("FROM notion_connections")) {return [connection];}
    if (sql.startsWith("SELECT 1 FROM notion_page_selections")) {return [{ "?column?": 1 }];}
    if (sql.includes("INSERT INTO ai_jobs")) {return [{ id: "job-ingest", queue: "q:ingest" }];}
    if (sql.includes("INSERT INTO sources")) {
      inserts.push(params);
      return [{ id: "source-1" }];
    }
    if (sql.includes("DELETE FROM rag_nodes")) {ragDeletes.push(params);}
    return null;
  });
  const res = await call("/integrations/notion/import", {
    method: "POST",
    body: { pageId: PAGE_COMPACT },
    query,
    fetch: fake.fetch,
  });
  return { res, calls, inserts, ragDeletes, texts };
};

test("import reads nested blocks, table rows and every page of children", async () => {
  const fake = notionFake((call) => {
    if (call.path === `/v1/pages/${PAGE}`) {
      return Response.json({
        url: `https://notion.so/${PAGE}`,
        properties: { Name: { type: "title", title: [{ plain_text: "포트폴리오" }] } },
      });
    }
    if (call.path === `/v1/blocks/${PAGE}/children` && !call.url.includes("start_cursor")) {
      return Response.json({
        results: [
          block("paragraph", "도입"),
          block("toggle", "", { id: "11111111-1111-4111-8111-111111111111", has_children: true }),
          block("table", "", { id: "22222222-2222-4222-8222-222222222222", has_children: true }),
          {
            type: "child_page",
            child_page: { title: "하위 페이지" },
            id: "33333333-3333-4333-8333-333333333333",
            has_children: true,
          },
        ],
        has_more: true,
        next_cursor: "next",
      });
    }
    if (call.path === `/v1/blocks/${PAGE}/children` && call.url.includes("start_cursor=next")) {
      return Response.json({ results: [block("paragraph", "둘째 쪽")], has_more: false });
    }
    if (call.path === "/v1/blocks/11111111-1111-4111-8111-111111111111/children") {
      return Response.json({ results: [block("paragraph", "중첩")], has_more: false });
    }
    if (call.path === "/v1/blocks/22222222-2222-4222-8222-222222222222/children") {
      return Response.json({
        results: [block("table_row", "가|나"), block("table_row", "다|라")],
        has_more: false,
      });
    }
    return new Response("{}", { status: 404 });
  });
  const { res, texts } = await importHarness(fake, { title: "포트폴리오", body: "" });
  assert.equal(res.status, 200);
  const body = parseJson<{ data: { sourceId: string; title: string; text: string } }>(await res.text());
  assert.equal(body.data.sourceId, "source-1");
  assert.equal(body.data.title, "포트폴리오");
  assert.equal(body.data.text, "도입\n중첩\n가 | 나\n다 | 라\n하위 페이지\n둘째 쪽");
  assert.equal(fake.calls.some((call) => call.path.includes("33333333")), false);
  void texts;
});

test("importing the same page again keeps the source id and replaces the text and index", async () => {
  let version = 1;
  const fake = notionFake((call) => {
    if (call.path === `/v1/pages/${PAGE}`) {
      return Response.json({
        url: `https://notion.so/${PAGE}`,
        properties: { Name: { type: "title", title: [{ plain_text: `버전 ${version}` }] } },
      });
    }
    if (call.path === `/v1/blocks/${PAGE}/children`) {
      return Response.json({ results: [block("paragraph", `본문 ${version}`)], has_more: false });
    }
    return new Response("{}", { status: 404 });
  });
  const first = await importHarness(fake, { title: "버전 1", body: "본문 1" });
  assert.equal(first.res.status, 200);
  version = 2;
  const second = await importHarness(fake, { title: "버전 2", body: "본문 2" });
  assert.equal(second.res.status, 200);
  const firstBody = parseJson<{ data: { sourceId: string; text: string } }>(await first.res.text());
  const secondBody = parseJson<{ data: { sourceId: string; text: string } }>(await second.res.text());
  assert.equal(firstBody.data.sourceId, secondBody.data.sourceId);
  assert.equal(secondBody.data.text, "본문 2");
  assert.equal(second.inserts[0][8], "본문 2");
  assert.ok(second.calls.some((call) => call.sql.includes("DELETE FROM rag_nodes") && call.params[0] === "source-1"));
});

test("deleting one page removes only its source and selection, even with the flag off", async () => {
  const { calls, query } = recorder();
  const res = await call(`/integrations/notion/pages/${PAGE_COMPACT}`, {
    method: "DELETE",
    env: { NOTION_ENABLED: "false" },
    query,
  });
  assert.equal(res.status, 204);
  const sourceDelete = calls.find((call) => call.sql.includes("DELETE FROM sources"));
  assert.ok(sourceDelete);
  assert.deepEqual(sourceDelete.params, [USER, PAGE]);
  const selectionDelete = calls.find((call) => call.sql.includes("DELETE FROM notion_page_selections"));
  assert.ok(selectionDelete);
  assert.deepEqual(selectionDelete.params, [USER, PAGE]);
  assert.ok(calls.some((call) => call.sql.includes("record_bot_audit_event") && call.params[1] === "notion.page_removed"));

  const bad = await call("/integrations/notion/pages/not-a-page", { method: "DELETE", query });
  assert.equal(bad.status, 400);
});

test("disconnect queues the access token, revokes it, and deletes the connection", async () => {
  const connection = await connectionRow();
  const fake = notionFake((call) => {
    if (call.url === "https://api.notion.com/v1/oauth/revoke") {return Response.json({});}
    return new Response("{}", { status: 404 });
  });
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM notion_connections")) {return [connection];}
    return null;
  });
  const res = await call("/integrations/notion", { method: "DELETE", query, fetch: fake.fetch });
  assert.equal(res.status, 204);
  const queued = calls.find((call) => call.sql.includes("INSERT INTO oauth_revocations"));
  assert.ok(queued);
  assert.equal(queued.params[2], connection.access_ciphertext);
  assert.ok(queued.sql.includes("'notion'"));
  const revoke = fake.calls.find((call) => call.url === "https://api.notion.com/v1/oauth/revoke");
  assert.ok(revoke);
  assert.deepEqual(JSON.parse(revoke.body), { token: "access-token" });
  assert.equal(
    revoke.headers.get("authorization"),
    "Basic " + bytesToBase64(new TextEncoder().encode("notion-client:notion-secret")),
  );
  assert.ok(calls.some((call) => call.sql === "DELETE FROM oauth_revocations WHERE id = $1"));
});

test("a Notion outage on disconnect still answers 204 and keeps the queued row", async () => {
  const connection = await connectionRow();
  const fake = notionFake(() => new Response("{}", { status: 500 }));
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM notion_connections")) {return [connection];}
    return null;
  });
  const res = await call("/integrations/notion", { method: "DELETE", query, fetch: fake.fetch });
  assert.equal(res.status, 204);
  assert.ok(calls.some((call) => call.sql.includes("INSERT INTO oauth_revocations")));
  assert.equal(calls.some((call) => call.sql === "DELETE FROM oauth_revocations WHERE id = $1"), false);
  assert.ok(calls.some((call) => call.sql.includes("DELETE FROM notion_connections")));
});

test("the hourly retry revokes a queued Notion token and skips a reconnected user", async () => {
  const { retryRevocations } = await import("../src/oauth-revocations.ts");
  const { masterKey } = await import("../src/crypto.ts");
  const sealed = await seal(await masterKey(MASTER), "access-token", USER, "notion");
  const row = {
    id: "00000000-0000-4000-8000-0000000000e1",
    user_id: USER,
    provider: "notion",
    token_ciphertext: sealed.ct,
    token_nonce: sealed.nonce,
    attempts: 0,
  };
  const fake = notionFake(() => Response.json({}));
  const first = recorder((sql) => {
    if (sql.includes("FROM oauth_revocations")) {return [row];}
    return null;
  });
  await retryRevocations({ query: first.query, fetch: fake.fetch }, env(), NOW);
  assert.ok(first.calls.some((call) => call.sql === "DELETE FROM oauth_revocations WHERE id = $1"));

  const connected = recorder((sql) => {
    if (sql.includes("FROM oauth_revocations")) {return [row];}
    if (sql.includes("FROM notion_connections")) {return [{ connected: 1 }];}
    return null;
  });
  const before = fake.calls.length;
  await retryRevocations({ query: connected.query, fetch: fake.fetch }, env(), NOW);
  assert.equal(fake.calls.length, before);
  assert.ok(connected.calls.some((call) => call.sql === "DELETE FROM oauth_revocations WHERE id = $1"));
});

test("the callback stores a refresh token and clears queued revocations", async () => {
  const { calls, query } = recorder((sql) => {
    if (sql.startsWith("DELETE FROM oauth_states")) {
      return [{
        state: "state-1",
        provider: "notion",
        code_challenge: "",
        redirect_uri: "https://core.example/api/v1/integrations/notion/callback",
        final_uri: "",
        expires_at: "2026-12-22T00:10:00Z",
        created_at: "2026-12-22T00:00:00Z",
        user_id: USER,
        purpose: "NOTION",
      }];
    }
    return null;
  });
  const fake = notionFake(() => Response.json({
    access_token: "access-token",
    refresh_token: "refresh-token",
    workspace_id: "workspace-1",
    bot_id: "bot-1",
  }));
  const res = await call("/integrations/notion/callback?state=state-1&code=code-1", { query, fetch: fake.fetch });
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location") ?? "", /status=connected&state=state-1$/);
  const insert = calls.find((call) => call.sql.includes("INSERT INTO notion_connections"));
  assert.ok(insert);
  assert.equal(insert.params[5] === null, false);
  assert.equal(insert.params[6] === null, false);
  assert.equal(await open(await masterKey(MASTER), insert.params[5], insert.params[6], USER, "notion"), "refresh-token");
  assert.ok(calls.some((call) => call.sql === "DELETE FROM oauth_revocations WHERE user_id = $1 AND provider = 'notion'"));
});

const unusedFetch: typeof fetch = async () => {
  throw new Error("must not call Notion");
};

const stateRow = (sql: string) => (sql.startsWith("DELETE FROM oauth_states") ? [{
    state: "state-1",
    provider: "notion",
    code_challenge: "",
    redirect_uri: "https://core.example/api/v1/integrations/notion/callback",
    final_uri: "",
    expires_at: "2026-12-22T00:10:00Z",
    created_at: "2026-12-22T00:00:00Z",
    user_id: USER,
    purpose: "NOTION",
  }] : null);

test("the callback reports a denied authorization and a failed exchange", async () => {
  const deniedQuery = recorder(stateRow);
  const failedQuery = recorder(stateRow);
  const denied = await call("/integrations/notion/callback?state=state-1&error=access_denied", {
    query: deniedQuery.query,
    fetch: unusedFetch,
  });
  assert.equal(denied.status, 302);
  assert.match(denied.headers.get("location") ?? "", /status=error&reason=authorization_denied&state=state-1$/);

  const failed = await call("/integrations/notion/callback?state=state-1&code=code-1", {
    query: failedQuery.query,
    fetch: async () => new Response("{}", { status: 500 }),
  });
  assert.equal(failed.status, 302);
  assert.match(failed.headers.get("location") ?? "", /status=error&reason=exchange_failed&state=state-1$/);
});


test("each ended Notion revoke writes one line without the token", async () => {
  const lines: Array<string> = [];
  const capture = (line: unknown) => { lines.push(String(line)); };
  const info = mock.method(console, "info", capture);
  const error = mock.method(console, "error", capture);
  try {
    for (const [status, body] of [[200, {}], [401, {}], [400, { error: "invalid_grant" }]] as const) {
      const reply: typeof fetch = async () => Response.json(body, { status });
      assert.equal(await revokeNotion(reply, "c", "s", "secret-token"), true);
    }
  } finally {
    info.mock.restore();
    error.mock.restore();
  }
  assert.deepEqual(lines, ["revoked", "refused_client", "already_gone"].map((answer) =>
    JSON.stringify({ event: "revoke_ended", provider: "notion", answer })));
  assert.equal(info.mock.callCount(), 2);
  assert.equal(lines.join("").includes("secret-token"), false);
});

test("an expired sign-in state is refused before any code is exchanged", async () => {
  const { calls, query } = recorder((sql) => (sql.startsWith("DELETE FROM oauth_states")
    ? [{ ...stateRow(sql)?.[0], expires_at: "2026-12-21T23:59:59Z" }] : null));
  const res = await call("/integrations/notion/callback?state=state-1&code=code-1", { query, fetch: unusedFetch });
  assert.equal(res.status, 401);
  assert.equal(calls.some((c) => c.sql.includes("INSERT INTO notion_connections")), false);
});

test("a 401 without a refresh token marks the connection for reconnecting", async () => {
  const connection = await connectionRow({ refresh: false });
  const fake = notionFake(() => new Response("{}", { status: 401 }));
  const { calls, query } = recorder((sql) => (sql.includes("FROM notion_connections") ? [connection] : null));
  await assert.rejects(
    () => notionFetch(ctxFor({ query, fetch: fake.fetch }, env(), NOW), connection, "GET", `/pages/${PAGE}`),
    (error: unknown) => error instanceof HttpError && error.code === "NOTION_RECONNECT_REQUIRED",
  );
  assert.ok(calls.some((c) => c.sql.includes("UPDATE notion_connections SET needs_reauth = true")));
});
