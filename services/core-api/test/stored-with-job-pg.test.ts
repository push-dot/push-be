// A stored file or imported page and its ingest job are written together, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { masterKey } from "../src/crypto.ts";
import type { Query, Transaction } from "../src/db.ts";
import type { Deps } from "../src/handler.ts";
import { seal } from "../src/token-seal.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";
const MASTER = "stored-with-job-master";
const PAGE = "01234567-89ab-cdef-0123-456789abcdef";
const DISPATCH = "https://dispatch.example";
const ENV = {
  AI_ORIGIN: "https://ai.example", DISPATCH_ORIGIN: DISPATCH, DISPATCH_SECRET: "[REDACTED-SECRET-05e62861]", TOKEN_ENCRYPTION_KEY: MASTER,
  GOOGLE_DRIVE_ENABLED: "true", GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "secret",
  NOTION_ENABLED: "true", NOTION_CLIENT_ID: "client", NOTION_CLIENT_SECRET: "secret", INTERNAL_API_SECRET: "internal-secret",
};

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const live = (): BotsPg => {
  if (!db) {throw new Error("no database");}
  return db;
};

type Fault = "none" | "job" | "commit" | "blocked";

const faultyQuery = (q: Query, fault: Fault): Query => async (sql, params) => {
  if (fault === "job" && sql.includes("INSERT INTO ai_jobs")) {throw new Error("queue down");}
  if (fault === "blocked" && sql.includes("FROM provider_blocks")) {return { rows: [{ cause: "test" }], rowCount: 1 };}
  return q(sql, params);
};

/** "commit" runs the whole work and then loses it, so whatever was sent before the commit shows. */
const faultyTransaction = (fault: Fault): Transaction => (work) => {
  const transaction = live().pg.transaction;
  if (!transaction) {throw new Error("no transaction");}
  return transaction(async (q) => {
    const out = await work(faultyQuery(q, fault));
    if (fault === "commit") {throw new Error("commit lost");}
    return out;
  });
};

const outside = (kicks: Array<string>): typeof fetch => async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === DISPATCH) {
    kicks.push(url.pathname);
    return Response.json({});
  }
  if (url.origin === ENV.AI_ORIGIN) {return Response.json({ data: { readable: true, scannedPage: false, residentNumber: false, text: null } });}
  if (url.pathname.endsWith(`/pages/${PAGE}`)) {return Response.json({ url: "https://notion.so/page", properties: {} });}
  if (url.pathname.endsWith("/children")) {
    return Response.json({ results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "본문" }] } }], has_more: false });
  }
  return url.searchParams.get("alt") === "media"
    ? new Response("본문")
    : Response.json({ id: "file1", name: "이력서", mimeType: "text/plain", size: "6" });
};

const send = async (user: Person, path: string, body: unknown, fault: Fault, bucket = new MemoryBucket(), asBot = false) => {
  const kicks: Array<string> = [];
  const deps: Partial<Deps> = { query: faultyQuery(live().queryAs(user), fault), transaction: faultyTransaction(fault), fetch: outside(kicks) };
  const res = await live().call(user, "POST", path, body, deps, {
    env: { ...ENV, FILES: bucket },
    headers: asBot ? { "x-push-internal-secret": "internal-secret", "x-push-act-as": user.id } : {},
  });
  return { ...res, kicks, bucket };
};

const count = async (sql: string, params: Array<unknown>): Promise<number> =>
  Number((await live().pg.query(sql, params)).rows[0]?.n);
const jobs = (user: Person): Promise<number> =>
  count("SELECT count(*)::int AS n FROM ai_jobs WHERE user_id = $1 AND type = 'ingest' AND status = 'QUEUED'", [user.id]);
const sources = (user: Person): Promise<number> => count("SELECT count(*)::int AS n FROM sources WHERE user_id = $1", [user.id]);
const purged = async (user: Person): Promise<Array<string>> =>
  (await live().pg.query("SELECT object_key FROM file_purges WHERE object_key LIKE $1", [`sources/${user.id}/%`])).rows.map((row) => String(row.object_key));

const pdf = (): FormData => {
  const form = new FormData();
  form.set("file", new File(["%PDF-1.7 attached"], "cv.pdf", { type: "application/pdf" }));
  form.set("kind", "RESUME");
  return form;
};

const chat = async (): Promise<{ user: Person; path: string; rows: () => Promise<number> }> => {
  const user = await live().employer("첨부회사", `files-${crypto.randomUUID()}@acme.example`);
  await live().pg.query("UPDATE companies SET plan = 'ULTRA' WHERE id = $1", [user.companyId]);
  const id = crypto.randomUUID();
  await live().pg.query("INSERT INTO conversations (id, user_id, company_id) VALUES ($1, $2, $3)", [id, user.id, user.companyId]);
  return { user, path: `/conversations/${id}/attachments`, rows: () => count("SELECT count(*)::int AS n FROM conversation_attachments WHERE conversation_id = $1", [id]) };
};

const sealed = async (user: Person, purpose: string): Promise<{ ct: string; nonce: string }> => {
  const out = await seal(await masterKey(MASTER), "access-token", user.id, purpose);
  return { ct: out.ct, nonce: out.nonce };
};

const consent = (user: Person, service: string) => live().pg.query(
  "INSERT INTO connection_consents (id, user_id, service, version, language, agreed_at) VALUES (gen_random_uuid(), $1, $2, '1.0', 'ko', now())",
  [user.id, service]);

const driveUser = async (): Promise<Person> => {
  const user = await live().person("PRO");
  const access = await sealed(user, "google");
  await live().pg.query(
    `INSERT INTO google_drive_connections (user_id, access_ciphertext, access_nonce, token_expires_at, needs_reauth, created_at, updated_at)
     VALUES ($1, decode($2, 'base64'), decode($3, 'base64'), now() + interval '1 hour', false, now(), now())`,
    [user.id, access.ct, access.nonce]);
  await live().pg.query(
    "INSERT INTO google_drive_files (user_id, file_id, name, mime_type, status, picked_at, updated_at) VALUES ($1, 'file1', '이력서', 'text/plain', 'IMPORTING', now(), now())",
    [user.id]);
  await consent(user, "drive");
  return user;
};

const notionUser = async (): Promise<Person> => {
  const user = await live().person("PRO");
  const access = await sealed(user, "notion");
  await live().pg.query(
    "INSERT INTO notion_connections (user_id, workspace_id, notion_bot_id, access_ciphertext, access_nonce, created_at) VALUES ($1, 'w', 'b', decode($2, 'base64'), decode($3, 'base64'), now())",
    [user.id, access.ct, access.nonce]);
  await live().pg.query("INSERT INTO notion_page_selections (user_id, page_id, created_at) VALUES ($1, $2, now())", [user.id, PAGE]);
  await consent(user, "notion");
  return user;
};

for (const fault of ["job", "commit"] as const) {
  test(`${fault} failure: a chat upload leaves no row, no job, no object and no kick`, { skip: SKIP }, async (t) => {
    t.mock.method(console, "error", () => undefined);
    const { user, path, rows } = await chat();
    const res = await send(user, path, pdf(), fault);
    assert.equal(res.status, 500);
    assert.deepEqual([await rows(), await jobs(user), res.bucket.objects.size, res.kicks], [0, 0, 0, []]);
  });

  test(`${fault} failure: a source upload leaves no row, no job and no kick, and queues the object`, { skip: SKIP }, async (t) => {
    t.mock.method(console, "error", () => undefined);
    const user = await live().person("FREE");
    const res = await send(user, "/sources", pdf(), fault);
    assert.equal(res.status, 500);
    assert.deepEqual([await sources(user), await jobs(user), res.kicks], [0, 0, []]);
    assert.deepEqual(await purged(user), [...res.bucket.objects.keys()]);
    assert.equal(res.bucket.objects.size, 1);
  });

  test(`${fault} failure: a Drive import stores no source, and the file shows as failed`, { skip: SKIP }, async (t) => {
    t.mock.method(console, "error", () => undefined);
    const user = await driveUser();
    const res = await send(user, "/integrations/drive/import", { fileId: "file1" }, fault);
    assert.equal(res.status, 500);
    assert.deepEqual([await sources(user), await jobs(user), res.kicks], [0, 0, []]);
    assert.equal(await count("SELECT count(*)::int AS n FROM google_drive_files WHERE user_id = $1 AND status = 'FAILED'", [user.id]), 1);
  });

  test(`${fault} failure: a Notion import stores no source`, { skip: SKIP }, async (t) => {
    t.mock.method(console, "error", () => undefined);
    const user = await notionUser();
    const res = await send(user, "/integrations/notion/import", { pageId: PAGE }, fault, new MemoryBucket(), true);
    assert.equal(res.status, 500);
    assert.deepEqual([await sources(user), await jobs(user), res.kicks], [0, 0, []]);
  });
}

test("a second upload of the same file that fails does not queue the first one's object", { skip: SKIP }, async (t) => {
  t.mock.method(console, "error", () => undefined);
  const user = await live().person("FREE");
  const first = await send(user, "/sources", pdf(), "none");
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal((await send(user, "/sources", pdf(), "job", first.bucket)).status, 500);
  assert.deepEqual([await sources(user), await jobs(user), await purged(user)], [1, 1, []]);
});

test("an upload on a database without the doc_kind column is written by a second transaction", { skip: SKIP }, async () => {
  const user = await live().person("FREE");
  let failed = false;
  const oldSchema: Transaction = (work) => faultyTransaction("none")((q) => work(async (sql, params) => {
    if (!failed && sql.startsWith("INSERT INTO sources")) {
      failed = true;
      // A real undefined column, so this transaction takes no further statement.
      await q("SELECT no_such_column FROM sources LIMIT 0");
    }
    return q(sql, params);
  }));
  const kicks: Array<string> = [];
  const res = await live().call(user, "POST", "/sources", pdf(), { transaction: oldSchema, fetch: outside(kicks) }, { env: { ...ENV, FILES: new MemoryBucket() } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual([failed, await sources(user), await jobs(user), kicks.length], [true, 1, 1, 1]);
});

test("with the AI provider blocked, each of the four is stored with one waiting job", { skip: SKIP }, async () => {
  const { user: employer, path, rows } = await chat();
  const attached = await send(employer, path, pdf(), "blocked");
  assert.equal(attached.status, 201, JSON.stringify(attached.body));
  assert.deepEqual([await rows(), await jobs(employer), attached.kicks], [1, 1, ["/internal/kick"]]);

  const uploader = await live().person("FREE");
  const uploaded = await send(uploader, "/sources", pdf(), "blocked");
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  assert.deepEqual([await sources(uploader), await jobs(uploader), uploaded.kicks], [1, 1, ["/internal/kick"]]);

  const driver = await driveUser();
  const driven = await send(driver, "/integrations/drive/import", { fileId: "file1" }, "blocked");
  assert.equal(driven.status, 200, JSON.stringify(driven.body));
  assert.deepEqual([await sources(driver), await jobs(driver), driven.kicks], [1, 1, ["/internal/kick"]]);

  const writer = await notionUser();
  const written = await send(writer, "/integrations/notion/import", { pageId: PAGE }, "blocked", new MemoryBucket(), true);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.deepEqual([await sources(writer), await jobs(writer), written.kicks], [1, 1, ["/internal/kick"]]);
});

