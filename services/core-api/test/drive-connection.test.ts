import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { masterKey } from "../src/crypto.ts";
import type { DbValue } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { retryRevocations } from "../src/oauth-revocations.ts";
import { open, seal } from "../src/token-seal.ts";
import { USER, parseJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-22T00:00:00Z");
const MASTER = "drive-master-key";
const DRIVE = "https://www.googleapis.com/auth/drive.file";
const CALENDAR = "https://www.googleapis.com/auth/calendar.events.owned";
const APP_REDIRECT = "push://integrations/drive/callback";
const CALLBACK = "/integrations/drive/callback";
const CALLBACK_PATH = "/api/v1/integrations/drive/callback";
const OTHER = "99999999-9999-4999-8999-999999999999";
const FILE_A = "fileA123";
const FILE_B = "fileB456";

const env = (extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "production",
  GOOGLE_DRIVE_ENABLED: "true",
  GOOGLE_CLIENT_ID: "client",
  GOOGLE_CLIENT_SECRET: "secret",
  TOKEN_ENCRYPTION_KEY: MASTER,
  ...extra,
});

type Row = Record<string, DbValue>;

const dbValue = (value: unknown): DbValue => {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  return null;
};

type Call = { method: string; url: string; path: string; body: string; headers: Headers };

type FakeFile = {
  name?: string;
  mimeType?: string;
  size?: number;
  text?: string;
  metaStatus?: number;
  mediaStatus?: number;
};

type FakeOptions = {
  token?: (call: Call) => Response;
  files?: Record<string, FakeFile>;
  revokeStatus?: number;
  revokeBody?: unknown;
  onCall?: (call: Call) => void;
};

const fakeGoogle = (options: FakeOptions = {}) => {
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
    options.onCall?.(call);
    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
      if (options.token) {return options.token(call);}
      return Response.json({
        access_token: "access-token",
        refresh_token: "refresh-token",
        expires_in: 3600,
        scope: DRIVE,
      });
    }
    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/revoke") {
      return Response.json(options.revokeBody ?? {}, { status: options.revokeStatus ?? 200 });
    }
    if (url.hostname === "www.googleapis.com") {
      const match = /^\/drive\/v3\/files\/([^/]+)(\/export)?$/.exec(url.pathname);
      if (!match) {return Response.json({ error: "no fake route" }, { status: 404 });}
      const id = decodeURIComponent(match[1]);
      const file = options.files?.[id];
      if (!file) {return Response.json({ error: "missing" }, { status: 404 });}
      if (match[2] === "/export") {
        if (file.mediaStatus) {return new Response("{}", { status: file.mediaStatus });}
        return new Response(file.text ?? "");
      }
      if (url.searchParams.get("alt") === "media") {
        if (file.mediaStatus) {return new Response("{}", { status: file.mediaStatus });}
        return new Response(file.text ?? "");
      }
      if (file.metaStatus) {return new Response("{}", { status: file.metaStatus });}
      return Response.json({
        id,
        name: file.name ?? id,
        mimeType: file.mimeType ?? "text/plain",
        size: String(file.size ?? (file.text ?? "").length),
        webViewLink: `https://drive.google.com/file/d/${id}`,
      });
    }
    return Response.json({ error: "no fake route" }, { status: 404 });
  };
  return { calls, fetch: fetchImpl };
};

const makeDb = () => {
  const state = {
    oauthStates: new Map<string, Row>(),
    codes: new Map<string, Row>(),
    connection: null as Row | null,
    files: new Map<string, Row>(),
    sources: new Map<string, Row>(),
    revocations: [] as Array<Row>,
    calendar: false,
    auditCodes: [] as Array<string>,
  };

  const answer = (sql: string, params: Array<DbValue>): Array<Row> | null => {
    if (sql.startsWith("INSERT INTO oauth_states")) {
      state.oauthStates.set(String(params[0]), {
        state: params[0], provider: "google", code_challenge: params[1], redirect_uri: params[2],
        final_uri: params[3], expires_at: params[4], created_at: params[5], user_id: params[6],
        purpose: "GOOGLE_DRIVE",
      });
      return [];
    }
    if (sql.startsWith("DELETE FROM oauth_states")) {
      const row = state.oauthStates.get(String(params[0]));
      if (!row) {return [];}
      state.oauthStates.delete(String(params[0]));
      return [row];
    }
    if (sql.startsWith("SELECT count(*)::int AS n FROM google_drive_files")) {
      return [{ n: state.files.size }];
    }
    if (sql.startsWith("INSERT INTO integration_codes")) {
      state.codes.set(String(params[0]), {
        code: params[0], user_id: params[1], code_challenge: params[2],
        payload: JSON.parse(String(params[3])), expires_at: params[4], used_at: null, created_at: params[5],
      });
      return [];
    }
    if (sql.startsWith("SELECT code, user_id, code_challenge, payload, expires_at, used_at FROM integration_codes")) {
      const row = state.codes.get(String(params[0]));
      return row ? [row] : [];
    }
    if (sql.startsWith("UPDATE integration_codes SET used_at")) {
      const row = state.codes.get(String(params[0]));
      if (!row || row.used_at !== null) {return [];}
      row.used_at = params[1];
      return [{}];
    }
    if (sql.startsWith("INSERT INTO google_drive_connections")) {
      const previous = state.connection;
      state.connection = {
        user_id: params[0],
        access_ciphertext: params[1],
        access_nonce: params[2],
        refresh_ciphertext: params[3] ?? previous?.refresh_ciphertext ?? null,
        refresh_nonce: params[4] ?? previous?.refresh_nonce ?? null,
        token_expires_at: params[5],
        needs_reauth: false,
        created_at: previous?.created_at ?? params[6],
        updated_at: params[6],
      };
      return [];
    }
    if (sql.startsWith("SELECT encode(access_ciphertext") && sql.includes("FROM google_drive_connections")) {
      return state.connection ? [state.connection] : [];
    }
    if (sql.startsWith("SELECT needs_reauth FROM google_drive_connections")) {
      return state.connection ? [{ needs_reauth: state.connection.needs_reauth }] : [];
    }
    if (sql.startsWith("SELECT 1 FROM google_drive_connections")
      || sql.startsWith("SELECT 1 AS connected FROM google_drive_connections")) {
      return state.connection ? [{ "?column?": 1 }] : [];
    }
    if (sql.startsWith("DELETE FROM google_drive_connections")) {
      const had = state.connection !== null;
      state.connection = null;
      return had ? [{}] : [];
    }
    if (sql.startsWith("UPDATE google_drive_connections SET needs_reauth = true")) {
      if (state.connection && state.connection.access_ciphertext === params[1]) {
        state.connection.needs_reauth = true;
      }
      return [];
    }
    if (sql.startsWith("UPDATE google_drive_connections SET access_ciphertext")) {
      if (state.connection && state.connection.access_ciphertext === params[5]) {
        state.connection.access_ciphertext = params[1];
        state.connection.access_nonce = params[2];
        if (params[3] !== null) {state.connection.token_expires_at = params[3];}
        state.connection.needs_reauth = false;
      }
      return [];
    }
    if (sql.startsWith("INSERT INTO google_drive_files")) {
      const fileId = String(params[1]);
      const existing = state.files.get(fileId);
      state.files.set(fileId, {
        user_id: params[0], file_id: fileId, name: existing?.name ?? "", mime_type: existing?.mime_type ?? "",
        status: "IMPORTING", picked_at: params[2], updated_at: params[2],
      });
      return [];
    }
    if (sql.startsWith("SELECT 1 FROM google_drive_files")) {
      const row = state.files.get(String(params[1]));
      return row && row.user_id === params[0] ? [{ "?column?": 1 }] : [];
    }
    if (sql.startsWith("UPDATE google_drive_files SET name = $3, mime_type = $4, status = 'READY'")) {
      const row = state.files.get(String(params[1]));
      if (row) {
        row.name = params[2];
        row.mime_type = params[3];
        row.status = "READY";
        row.updated_at = params[4];
      }
      return [];
    }
    if (sql.startsWith("UPDATE google_drive_files SET status = 'FAILED'")) {
      const row = state.files.get(String(params[1]));
      if (row) {
        row.status = "FAILED";
        if (params[2] !== null) {row.name = params[2];}
        if (params[3] !== null) {row.mime_type = params[3];}
        row.updated_at = params[4];
      }
      return [];
    }
    if (sql.startsWith("DELETE FROM google_drive_files")) {
      const count = state.files.size;
      state.files.clear();
      return Array.from({ length: count }, () => ({}));
    }
    if (sql.startsWith("SELECT f.file_id, f.name, f.mime_type, f.status, f.picked_at,")) {
      return [...state.files.values()]
        .sort((a, b) => String(b.picked_at).localeCompare(String(a.picked_at))
          || String(a.file_id).localeCompare(String(b.file_id)))
        .map((row) => ({ ...row, source_id: state.sources.get(String(row.file_id))?.id ?? null }));
    }
    if (sql.startsWith("INSERT INTO sources")) {
      const row = {
        id: params[0], user_id: params[1], file_name: params[2], size: params[3], sha256: params[4],
        path: params[5], origin: params[6], created_at: params[7], ocr_text: params[8],
        external_id: params[9], external_url: params[10],
      };
      state.sources.set(String(params[9]), row);
      return [{ id: params[0] }];
    }
    if (sql.startsWith("DELETE FROM sources")) {
      if (sql.includes("external_id = $2")) {
        const row = state.sources.get(String(params[1]));
        if (!row) {return [];}
        state.sources.delete(String(params[1]));
        return [row];
      }
      const removed = [...state.sources.values()].filter((row) => row.origin === params[1]);
      for (const row of removed) {state.sources.delete(String(row.external_id));}
      return removed;
    }
    if (sql.startsWith("DELETE FROM rag_nodes")) {return [];}
    if (sql.includes("INSERT INTO ai_jobs")) {return [{ id: "job-ingest", queue: "q:ingest" }];}
    if (sql.startsWith("SELECT record_bot_audit_event")) {
      state.auditCodes.push(String(params[1]));
      return [{ id: "audit" }];
    }
    if (sql.startsWith("INSERT INTO oauth_revocations")) {
      state.revocations.push({
        id: params[0], user_id: params[1], provider: "google", token_ciphertext: params[2],
        token_nonce: params[3], attempts: 0, next_attempt_at: params[4], created_at: params[5],
      });
      return [];
    }
    if (sql.startsWith("DELETE FROM oauth_revocations WHERE id = $1")) {
      const index = state.revocations.findIndex((row) => row.id === params[0]);
      if (index < 0) {return [];}
      state.revocations.splice(index, 1);
      return [{}];
    }
    if (sql.startsWith("DELETE FROM oauth_revocations WHERE user_id = $1 AND provider = 'google'")) {
      const count = state.revocations.length;
      state.revocations = [];
      return Array.from({ length: count }, () => ({}));
    }
    if (sql.startsWith("UPDATE oauth_revocations SET next_attempt_at = $3")) {
      for (const row of state.revocations) {
        if (row.id !== params[1]) {row.next_attempt_at = params[2];}
      }
      return [];
    }
    if (sql.startsWith("UPDATE oauth_revocations SET next_attempt_at = $2")) {
      const row = state.revocations.find((item) => item.id === params[0]);
      if (row) {row.next_attempt_at = params[1];}
      return [];
    }
    if (sql.startsWith("SELECT id, user_id, provider") && sql.includes("FROM oauth_revocations")) {
      return state.revocations;
    }
    if (sql.startsWith("SELECT 1 FROM google_integrations")
      || sql.startsWith("SELECT 1 AS connected FROM google_integrations")) {
      return state.calendar ? [{ "?column?": 1 }] : [];
    }
    return null;
  };

  const { calls, query } = recorder((sql, params) => answer(sql, params.map(dbValue)));
  return { state, calls, query };
};

const request = (
  path: string,
  opts: { method?: string; body?: unknown; env?: Partial<CoreEnv>; db: ReturnType<typeof makeDb>; fetch: typeof fetch },
) => {
  const headers = new Headers({ authorization: "Bearer t" });
  if (opts.body !== undefined) {headers.set("content-type", "application/json");}
  if (opts.method === "POST") {headers.set("idempotency-key", crypto.randomUUID());}
  return handle(new Request("https://core.example/api/v1" + path, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  }), env(opts.env), { query: opts.db.query, now: () => NOW, fetch: opts.fetch });
};

const seedState = (
  db: ReturnType<typeof makeDb>,
  extra: Partial<Row> = {},
) => {
  const row = {
    state: "state-1",
    provider: "google",
    code_challenge: "challenge",
    redirect_uri: "https://core.example" + CALLBACK_PATH,
    final_uri: APP_REDIRECT,
    expires_at: "2026-12-22T00:10:00Z",
    created_at: "2026-12-22T00:00:00Z",
    user_id: USER,
    purpose: "GOOGLE_DRIVE",
    ...extra,
  };
  db.state.oauthStates.set(String(row.state), row);
  return row;
};

const seedConnection = async (
  db: ReturnType<typeof makeDb>,
  opts: { refresh?: boolean; needsReauth?: boolean } = {},
) => {
  const key = await masterKey(MASTER);
  const access = await seal(key, "access-token", USER, "google");
  const refresh = opts.refresh === false ? null : await seal(key, "refresh-token", USER, "google");
  db.state.connection = {
    user_id: USER,
    access_ciphertext: access.ct,
    access_nonce: access.nonce,
    refresh_ciphertext: refresh?.ct ?? null,
    refresh_nonce: refresh?.nonce ?? null,
    token_expires_at: null,
    needs_reauth: opts.needsReauth === true,
    created_at: "2026-12-21T00:00:00Z",
    updated_at: "2026-12-21T00:00:00Z",
  };
  return db.state.connection;
};

const seedFile = (db: ReturnType<typeof makeDb>, fileId: string, extra: Partial<Row> = {}) => {
  const row = {
    user_id: USER,
    file_id: fileId,
    name: fileId,
    mime_type: "text/plain",
    status: "READY",
    picked_at: "2026-12-21T00:00:00Z",
    updated_at: "2026-12-21T00:00:00Z",
    ...extra,
  };
  db.state.files.set(fileId, row);
  return row;
};

const challengeFor = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");

const pick = async (
  db: ReturnType<typeof makeDb>,
  fetchImpl: typeof fetch,
  ids: Array<string>,
  opts: { verifier?: string; env?: Partial<CoreEnv>; code?: string } = {},
) => {
  const verifier = opts.verifier ?? "verifier-1";
  const connect = await request("/integrations/drive/connect", {
    method: "POST",
    body: { redirectUri: APP_REDIRECT, codeChallenge: challengeFor(verifier) },
    db,
    fetch: fetchImpl,
    env: opts.env,
  });
  assert.equal(connect.status, 200);
  const connected = parseJson<{ data: { state: string } }>(await connect.text());
  const params = new URLSearchParams({ state: connected.data.state, code: opts.code ?? "code-1" });
  if (ids.length > 0) {params.set("picked_file_ids", ids.join(","));}
  const callback = await request(`${CALLBACK}?${params.toString()}`, { db, fetch: fetchImpl, env: opts.env });
  const location = callback.headers.get("location") ?? "";
  const returned = new URLSearchParams(location.split("?")[1] ?? "");
  // The app accepts the return only with the state it was given, exactly once.
  assert.deepEqual(returned.getAll("state"), [connected.data.state]);
  const integrationCode = returned.get("code") ?? "";
  return { verifier, connect, callback, location, integrationCode };
};

const exchange = (
  db: ReturnType<typeof makeDb>,
  fetchImpl: typeof fetch,
  code: string,
  verifier: string,
  extraEnv: Partial<CoreEnv> = {},
) => request("/integrations/drive/exchange", {
  method: "POST",
  body: { code, codeVerifier: verifier },
  db,
  fetch: fetchImpl,
  env: extraEnv,
});

const importFile = (
  db: ReturnType<typeof makeDb>,
  fetchImpl: typeof fetch,
  fileId: string,
  extraEnv: Partial<CoreEnv> = {},
) => request("/integrations/drive/import", {
  method: "POST",
  body: { fileId },
  db,
  fetch: fetchImpl,
  env: extraEnv,
});

const disconnect = (
  db: ReturnType<typeof makeDb>,
  fetchImpl: typeof fetch,
  extraEnv: Partial<CoreEnv> = {},
) => request("/integrations/drive", { method: "DELETE", db, fetch: fetchImpl, env: extraEnv });

const driveFiles = (body: string) => parseJson<{
  data: { files: Array<{ id: string; name: string; mimeType: string; status: string; sourceId: string | null; pickedAt: string }> };
}>(body).data.files;

test("connect returns a Drive-only authorization URL with the picker parameters", async () => {
  const db = makeDb();
  const google = fakeGoogle();
  const res = await request("/integrations/drive/connect", {
    method: "POST",
    body: { redirectUri: APP_REDIRECT, codeChallenge: "challenge" },
    db,
    fetch: google.fetch,
  });
  assert.equal(res.status, 200);
  const body = parseJson<{ data: { authorizationUrl: string; state: string; expiresAt: string } }>(await res.text());
  const url = new URL(body.data.authorizationUrl);
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.deepEqual(url.searchParams.getAll("scope"), [DRIVE]);
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("trigger_onepick"), "true");
  assert.equal(url.searchParams.get("allow_multiple"), "true");
  assert.equal(
    url.searchParams.get("mimetypes"),
    ["application/vnd.google-apps.document", "text/plain", "text/markdown", "text/csv", "application/json"].join(","),
  );
  assert.equal(url.searchParams.get("redirect_uri"), "https://core.example" + CALLBACK_PATH);
  assert.equal(url.searchParams.get("state"), body.data.state);
  const stored = db.state.oauthStates.get(body.data.state);
  assert.equal(stored?.purpose, "GOOGLE_DRIVE");
  assert.equal(stored?.provider, "google");
  assert.equal(stored?.code_challenge, "challenge");

  const bad = await request("/integrations/drive/connect", {
    method: "POST",
    body: { redirectUri: "push://somewhere-else", codeChallenge: "challenge" },
    db,
    fetch: google.fetch,
  });
  assert.equal(bad.status, 400);
  assert.equal(parseJson<{ error: { details: { field: string } } }>(await bad.text()).error.details.field, "redirectUri");
});

test("callback reports authorization_denied", async () => {
  const db = makeDb();
  seedState(db);
  const google = fakeGoogle();
  const res = await request(`${CALLBACK}?state=state-1&error=access_denied`, { db, fetch: google.fetch });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `${APP_REDIRECT}?status=error&reason=authorization_denied&state=state-1`);
  assert.equal(google.calls.length, 0);
});

test("callback reports no_files", async () => {
  const db = makeDb();
  seedState(db);
  const google = fakeGoogle();
  const res = await request(`${CALLBACK}?state=state-1&code=code-1`, { db, fetch: google.fetch });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `${APP_REDIRECT}?status=error&reason=no_files&state=state-1`);
  assert.equal(google.calls.length, 0);
});

test("callback refuses 21 picked files before calling Google", async () => {
  const db = makeDb();
  seedState(db);
  const google = fakeGoogle();
  const ids = Array.from({ length: 21 }, (_, i) => `file${String(i).padStart(5, "0")}`);
  const res = await request(`${CALLBACK}?state=state-1&code=code-1&picked_file_ids=${ids.join(",")}`, {
    db,
    fetch: google.fetch,
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `${APP_REDIRECT}?status=error&reason=too_many_files&state=state-1`);
  assert.equal(google.calls.length, 0);
});

test("callback refuses one pick that would pass 100 stored files", async () => {
  const db = makeDb();
  seedState(db);
  for (let i = 0; i < 100; i += 1) {seedFile(db, `stored${String(i).padStart(5, "0")}`);}
  const google = fakeGoogle();
  const res = await request(`${CALLBACK}?state=state-1&code=code-1&picked_file_ids=${FILE_A}`, {
    db,
    fetch: google.fetch,
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `${APP_REDIRECT}?status=error&reason=too_many_files&state=state-1`);
  assert.equal(google.calls.length, 0);
});

test("callback reports exchange_failed for a token error", async () => {
  const db = makeDb();
  seedState(db);
  const google = fakeGoogle({ token: () => new Response("{}", { status: 500 }) });
  const res = await request(`${CALLBACK}?state=state-1&code=code-1&picked_file_ids=${FILE_A}`, {
    db,
    fetch: google.fetch,
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `${APP_REDIRECT}?status=error&reason=exchange_failed&state=state-1`);
});

test("callback reports exchange_failed when the grant lacks drive.file", async () => {
  const db = makeDb();
  seedState(db);
  const google = fakeGoogle({
    token: () => Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600, scope: CALENDAR }),
  });
  const res = await request(`${CALLBACK}?state=state-1&code=code-1&picked_file_ids=${FILE_A}`, {
    db,
    fetch: google.fetch,
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `${APP_REDIRECT}?status=error&reason=exchange_failed&state=state-1`);
});

test("a used, expired, wrong-purpose or userless state is 401", async () => {
  for (const extra of [
    { expires_at: "2026-12-21T23:59:59Z" },
    { purpose: "GOOGLE" },
    { user_id: null },
  ]) {
    const db = makeDb();
    seedState(db, extra);
    const google = fakeGoogle();
    const res = await request(`${CALLBACK}?state=state-1&code=code-1&picked_file_ids=${FILE_A}`, {
      db,
      fetch: google.fetch,
    });
    assert.equal(res.status, 401);
  }
  const missing = makeDb();
  const google = fakeGoogle();
  const res = await request(`${CALLBACK}?state=state-1&code=code-1&picked_file_ids=${FILE_A}`, {
    db: missing,
    fetch: google.fetch,
  });
  assert.equal(res.status, 401);
});

test("a Calendar code is refused at drive/exchange and a Drive code at google/complete", async () => {
  const key = await masterKey(MASTER);
  const verifier = "verifier-1";
  const challenge = challengeFor(verifier);

  const calendarDb = makeDb();
  const calendarPayload = JSON.stringify({ accessToken: "a", refreshToken: "r", scope: CALENDAR, expiresIn: 3600 });
  const calendarSealed = await seal(key, calendarPayload, USER, "google");
  calendarDb.state.codes.set("calendar-code", {
    code: "calendar-code",
    user_id: USER,
    code_challenge: challenge,
    payload: { ciphertext: calendarSealed.ct, nonce: calendarSealed.nonce },
    expires_at: "2099-01-01T00:00:00Z",
    used_at: null,
  });
  const calendarRes = await exchange(calendarDb, fakeGoogle().fetch, "calendar-code", verifier);
  assert.equal(calendarRes.status, 401);
  assert.equal(calendarDb.state.connection, null);

  const driveDb = makeDb();
  const drivePayload = JSON.stringify({ accessToken: "a", refreshToken: "r", expiresIn: 3600, fileIds: [FILE_A] });
  const driveSealed = await seal(key, drivePayload, USER, "google_drive");
  driveDb.state.codes.set("drive-code", {
    code: "drive-code",
    user_id: USER,
    code_challenge: challenge,
    payload: { ciphertext: driveSealed.ct, nonce: driveSealed.nonce },
    expires_at: "2099-01-01T00:00:00Z",
    used_at: null,
  });
  const driveRes = await request("/integrations/google/complete", {
    method: "POST",
    body: { integrationCode: "drive-code", codeVerifier: verifier },
    db: driveDb,
    fetch: fakeGoogle().fetch,
  });
  assert.notEqual(driveRes.status, 200);
  assert.equal(driveDb.state.codes.get("drive-code")?.used_at, null);
});

test("a wrong PKCE verifier and another user's code are 401", async () => {
  const key = await masterKey(MASTER);
  const verifier = "verifier-1";
  const payload = JSON.stringify({ accessToken: "a", refreshToken: "r", expiresIn: 3600, fileIds: [FILE_A] });
  const sealed = await seal(key, payload, USER, "google_drive");
  const make = (userId: string) => {
    const db = makeDb();
    db.state.codes.set("drive-code", {
      code: "drive-code",
      user_id: userId,
      code_challenge: challengeFor(verifier),
      payload: { ciphertext: sealed.ct, nonce: sealed.nonce },
      expires_at: "2099-01-01T00:00:00Z",
      used_at: null,
    });
    return db;
  };

  const wrongPkce = await exchange(make(USER), fakeGoogle().fetch, "drive-code", "wrong-verifier");
  assert.equal(wrongPkce.status, 401);
  const otherUser = await exchange(make(OTHER), fakeGoogle().fetch, "drive-code", verifier);
  assert.equal(otherUser.status, 401);
});

test("one refused file is FAILED while the other is READY", async () => {
  const db = makeDb();
  const google = fakeGoogle({
    files: {
      [FILE_A]: { name: "이력서", mimeType: "text/plain", text: "원격 근무 경험" },
      [FILE_B]: { name: "거절", mimeType: "text/plain", metaStatus: 403 },
    },
  });
  const picked = await pick(db, google.fetch, [FILE_A, FILE_B]);
  const res = await exchange(db, google.fetch, picked.integrationCode, picked.verifier);
  assert.equal(res.status, 200);
  const files = driveFiles(await res.text());
  assert.deepEqual(files.map((file) => [file.id, file.status]), [
    [FILE_A, "READY"],
    [FILE_B, "FAILED"],
  ]);
  assert.equal(db.state.sources.size, 1);
  assert.equal(db.state.sources.has(FILE_A), true);
});

test("a file over the size limit is FAILED", async () => {
  const db = makeDb();
  const google = fakeGoogle({
    files: { [FILE_A]: { name: "큰 파일", mimeType: "text/plain", size: 4_000_001, text: "x" } },
  });
  const picked = await pick(db, google.fetch, [FILE_A]);
  const res = await exchange(db, google.fetch, picked.integrationCode, picked.verifier);
  assert.equal(res.status, 200);
  assert.deepEqual(driveFiles(await res.text()).map((file) => file.status), ["FAILED"]);
  assert.equal(db.state.sources.size, 0);
});

test("a second pick keeps the first files and the old refresh token", async () => {
  const db = makeDb();
  let grants = 0;
  const google = fakeGoogle({
    files: {
      [FILE_A]: { name: "첫 파일", mimeType: "text/plain", text: "첫 본문" },
      [FILE_B]: { name: "둘째 파일", mimeType: "text/markdown", text: "둘째 본문" },
    },
    token: (call) => {
      const form = new URLSearchParams(call.body);
      const firstGrant = form.get("grant_type") === "authorization_code" && grants === 0;
      if (form.get("grant_type") === "authorization_code") {grants += 1;}
      return Response.json({
        access_token: "access-token",
        refresh_token: firstGrant ? "refresh-token" : "",
        expires_in: 3600,
        scope: DRIVE,
      });
    },
  });
  const first = await pick(db, google.fetch, [FILE_A]);
  const firstRes = await exchange(db, google.fetch, first.integrationCode, first.verifier);
  assert.equal(firstRes.status, 200);
  const firstRefresh = db.state.connection?.refresh_ciphertext;

  const second = await pick(db, google.fetch, [FILE_B], { verifier: "verifier-2" });
  const secondRes = await exchange(db, google.fetch, second.integrationCode, second.verifier);
  assert.equal(secondRes.status, 200);
  assert.deepEqual(driveFiles(await secondRes.text()).map((file) => file.id), [FILE_B]);
  assert.deepEqual([...db.state.files.keys()].sort(), [FILE_A, FILE_B]);
  assert.equal(db.state.connection?.refresh_ciphertext, firstRefresh);
  const key = await masterKey(MASTER);
  assert.equal(
    await open(key, db.state.connection?.refresh_ciphertext, db.state.connection?.refresh_nonce, USER, "google"),
    "refresh-token",
  );
});

test("import of an id that was not picked is 404 and never calls Google", async () => {
  const db = makeDb();
  const google = fakeGoogle();
  const res = await importFile(db, google.fetch, FILE_A);
  assert.equal(res.status, 404);
  assert.equal(google.calls.length, 0);
});

test("another user's file id is 404 on delete", async () => {
  const db = makeDb();
  seedFile(db, FILE_A, { user_id: OTHER });
  const google = fakeGoogle();
  const res = await request(`/integrations/drive/files/${FILE_A}`, {
    method: "DELETE",
    db,
    fetch: google.fetch,
  });
  assert.equal(res.status, 404);
  assert.equal(db.state.files.has(FILE_A), true);

  const bad = await request("/integrations/drive/files/bad!", {
    method: "DELETE",
    db,
    fetch: google.fetch,
  });
  assert.equal(bad.status, 400);
});

test("a file removed while it is read leaves no sources row", async () => {
  const db = makeDb();
  const google = fakeGoogle({
    files: { [FILE_A]: { name: "이력서", mimeType: "text/plain", text: "본문" } },
    onCall: (call) => {
      if (call.path.endsWith(`/files/${FILE_A}`) && call.url.includes("alt=media")) {
        db.state.files.delete(FILE_A);
      }
    },
  });
  const picked = await pick(db, google.fetch, [FILE_A]);
  const res = await exchange(db, google.fetch, picked.integrationCode, picked.verifier);
  assert.equal(res.status, 200);
  assert.deepEqual(driveFiles(await res.text()), []);
  assert.equal(db.state.sources.size, 0);
});

test("disconnect with Calendar connected queues the token without calling Google", async () => {
  const db = makeDb();
  await seedConnection(db);
  seedFile(db, FILE_A);
  db.state.sources.set(FILE_A, { id: "source-1", external_id: FILE_A, origin: "GOOGLE_DRIVE" });
  db.state.calendar = true;
  const google = fakeGoogle();
  const res = await disconnect(db, google.fetch);
  assert.equal(res.status, 204);
  assert.equal(google.calls.filter((call) => call.path === "/revoke").length, 0);
  assert.equal(db.state.revocations.length, 1);
  assert.equal(db.state.revocations[0].next_attempt_at, "2026-12-22T01:00:00Z");
  assert.equal(db.state.connection, null);
  assert.equal(db.state.files.size, 0);
  assert.equal(db.state.sources.size, 0);
  assert.ok(db.state.auditCodes.includes("drive.disconnected"));
});

test("disconnect without Calendar revokes the refresh token and deletes the queue row", async () => {
  const db = makeDb();
  await seedConnection(db);
  seedFile(db, FILE_A);
  db.state.sources.set(FILE_A, { id: "source-1", external_id: FILE_A, origin: "GOOGLE_DRIVE" });
  const google = fakeGoogle();
  const res = await disconnect(db, google.fetch);
  assert.equal(res.status, 204);
  const revoke = google.calls.find((call) => call.path === "/revoke");
  assert.ok(revoke);
  assert.equal(new URLSearchParams(revoke.body).get("token"), "refresh-token");
  assert.equal(db.state.revocations.length, 0);
  assert.equal(db.state.connection, null);
  assert.equal(db.state.files.size, 0);
  assert.equal(db.state.sources.size, 0);
});

test("retry waits while Drive or Calendar is connected and does not raise attempts", async () => {
  const key = await masterKey(MASTER);
  const sealed = await seal(key, "refresh-token", USER, "google");
  for (const connected of ["calendar", "drive"] as const) {
    const db = makeDb();
    db.state.revocations.push({
      id: "revocation-1",
      user_id: USER,
      provider: "google",
      token_ciphertext: sealed.ct,
      token_nonce: sealed.nonce,
      attempts: 2,
      next_attempt_at: "2026-12-21T00:00:00Z",
      created_at: "2026-12-21T00:00:00Z",
    });
    if (connected === "calendar") {db.state.calendar = true;}
    else {await seedConnection(db);}
    const google = fakeGoogle();
    await retryRevocations({ query: db.query, fetch: google.fetch }, env(), NOW);
    assert.equal(google.calls.filter((call) => call.path === "/revoke").length, 0);
    assert.equal(db.state.revocations.length, 1);
    assert.equal(db.state.revocations[0].attempts, 2);
    assert.equal(db.state.revocations[0].next_attempt_at, "2026-12-22T01:00:00Z");
  }
});

test("disconnect leaves no connection, picked file, source or rag node rows", async () => {
  const db = makeDb();
  await seedConnection(db);
  seedFile(db, FILE_A);
  db.state.sources.set(FILE_A, { id: "source-1", external_id: FILE_A, origin: "GOOGLE_DRIVE" });
  const google = fakeGoogle();
  const res = await disconnect(db, google.fetch);
  assert.equal(res.status, 204);
  assert.equal(db.state.connection, null);
  assert.equal(db.state.files.size, 0);
  assert.equal(db.state.sources.size, 0);
  assert.equal(db.calls.some((call) => call.sql.startsWith("DELETE FROM rag_nodes")), false);
});

test("an IMPORTING row older than ten minutes is shown as FAILED", async () => {
  const db = makeDb();
  await seedConnection(db);
  seedFile(db, FILE_A, {
    status: "IMPORTING",
    picked_at: "2026-12-21T23:49:59Z",
  });
  seedFile(db, FILE_B, {
    status: "IMPORTING",
    picked_at: "2026-12-21T23:55:00Z",
  });
  const google = fakeGoogle();
  const res = await request("/integrations/drive", { db, fetch: google.fetch });
  assert.equal(res.status, 200);
  const body = parseJson<{
    data: { enabled: boolean; connected: boolean; needsReauth: boolean; files: Array<{ id: string; status: string }> };
  }>(await res.text());
  assert.equal(body.data.enabled, true);
  assert.equal(body.data.connected, true);
  assert.deepEqual(body.data.files.map((file) => [file.id, file.status]), [
    [FILE_B, "IMPORTING"],
    [FILE_A, "FAILED"],
  ]);
});

test("GET with the flag off is 200 with enabled false", async () => {
  const db = makeDb();
  await seedConnection(db);
  seedFile(db, FILE_A);
  const google = fakeGoogle();
  const res = await request("/integrations/drive", {
    db,
    fetch: google.fetch,
    env: { GOOGLE_DRIVE_ENABLED: "false" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(parseJson<{ data: unknown }>(await res.text()).data, {
    enabled: false,
    connected: false,
    needsReauth: false,
    files: [],
    consentRequired: false,
    consentVersion: "1.0",
  });
});

test("import refreshes an expired token and marks needs_reauth on invalid_grant", async () => {
  const db = makeDb();
  await seedConnection(db);
  db.state.connection!.token_expires_at = "2026-12-21T23:00:00Z";
  const google = fakeGoogle({
    token: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
  });
  seedFile(db, FILE_A);
  const res = await importFile(db, google.fetch, FILE_A);
  assert.equal(res.status, 409);
  assert.equal(parseJson<{ error: { code: string } }>(await res.text()).error.code, "NEEDS_REAUTH");
  assert.equal(db.state.connection?.needs_reauth, true);
});

test("an expired connect code is 401 and makes no connection", async () => {
  const verifier = "verifier-1";
  const payload = JSON.stringify({ accessToken: "a", refreshToken: "r", expiresIn: 3600, fileIds: [FILE_A] });
  const sealed = await seal(await masterKey(MASTER), payload, USER, "google_drive");
  const db = makeDb();
  db.state.codes.set("drive-code", {
    code: "drive-code", user_id: USER, code_challenge: challengeFor(verifier),
    payload: { ciphertext: sealed.ct, nonce: sealed.nonce },
    expires_at: new Date(NOW.getTime() - 1000).toISOString(), used_at: null,
  });
  const res = await exchange(db, fakeGoogle().fetch, "drive-code", verifier);
  assert.equal(res.status, 401);
  assert.equal(db.state.connection, null);
});

test("a Google Docs export whose title ends in .pdf is not refused", async () => {
  const db = makeDb();
  const google = fakeGoogle({ files: { [FILE_A]: { name: "이력서.pdf", mimeType: "application/vnd.google-apps.document", text: "원격 근무 경험" } } });
  const picked = await pick(db, google.fetch, [FILE_A]);
  const res = await exchange(db, google.fetch, picked.integrationCode, picked.verifier);
  assert.deepEqual(driveFiles(await res.text()).map((file) => file.status), ["READY"]);
});
