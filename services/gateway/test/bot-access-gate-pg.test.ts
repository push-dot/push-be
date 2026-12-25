// The push-bot entry check on a migrated Postgres (BILLING_PG_URL), through the gateway. Core is the real handler
// and the AI service is a probe, so one test reaches every owner of a /api/v1/bots path.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle, resetLimits } from "../src/handler.ts";
import type { Deps, FrontEnv } from "../src/handler.ts";
import type { CoreEnv, Deps as CoreDeps } from "../../core-api/src/handler.ts";
import type { BotsPg } from "../../core-api/test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";
const TOKEN = "bot-access-gate";
const BOT = "12345678-1234-4678-9234-567812345678";
// Core answers the first two, the AI service the transcript, and the gateway itself the stream and its cancel.
const PATHS: Array<[string, string]> = [
  ["GET", "/bots"],
  ["POST", `/bots/${BOT}/messages/stream`],
  ["GET", `/bots/${BOT}/transcript`],
  ["GET", `/bots/${BOT}/stream`],
  ["POST", `/bots/${BOT}/stream/cancel`],
];

let db: BotsPg | undefined;
let core: { handle: (request: Request, env: CoreEnv, deps: CoreDeps) => Promise<Response> } | undefined;
before(async () => {
  if (!URL_) {return;}
  db = await (await import("../../core-api/test-support/bots-pg.ts")).botsPg(URL_);
  core = await import("../../core-api/src/handler.ts");
});
after(async () => { await db?.close(); });

const send = (userId: string, method: string, path: string, client: boolean, failing?: string): Promise<Response> => {
  resetLimits();
  const dev = { APP_ENV: "development", DEV_AUTH_TOKEN: TOKEN, DEV_USER_ID: userId };
  const env: FrontEnv = {
    ...dev,
    AI_ORIGIN: "https://ai.example.test",
    AI_SHARED_SECRET: "secret",
    SSE_MAX_POLLS: "1",
    CORE: { fetch: (request) => core!.handle(request, { ...dev, QUEUE_BACKEND: "redis" }, { query: db!.pg.query, transaction: db!.pg.transaction }) },
  };
  const deps: Deps = {
    query: async (sql, params) => {
      if (failing && sql.includes(failing)) {throw new Error("db down");}
      return (await db!.pg.query(sql, params)).rows;
    },
    sleep: async () => {},
    fetch: async () => new Response(JSON.stringify({ probe: "ai" }), { status: 200, headers: { "content-type": "application/json" } }),
  };
  const headers = new Headers({ authorization: `Bearer ${TOKEN}`, "content-type": "application/json" });
  if (client) {headers.set("x-client-app", "push-bot");}
  if (method === "POST") {headers.set("idempotency-key", crypto.randomUUID());}
  return handle(new Request(`https://push-be.example/api/v1${path}`, {
    method, headers, body: method === "POST" ? JSON.stringify({ text: "hi" }) : undefined,
  }), env, deps);
};

const codeOf = async (res: Response): Promise<string | null> => {
  if (res.status !== 403) {return null;}
  const body: { error?: { code?: string } } = await res.json();
  return body.error?.code ?? null;
};

test("push-bot is refused on every /api/v1/bots path until admitted, whoever answers the path", { skip: SKIP }, async () => {
  const user = await db!.person("FREE");
  for (const [method, path] of PATHS) {
    assert.equal(await codeOf(await send(user.id, method, path, true)), "BOT_ACCESS_REQUIRED", `${method} ${path} with the push-bot header`);
    assert.equal(await codeOf(await send(user.id, method, path, false)), null, `${method} ${path} from the Push app`);
  }
  await db!.pg.query("INSERT INTO bot_access (user_id, status, source, admitted_at) VALUES ($1, 'ADMITTED', 'STAFF', now())", [user.id]);
  for (const [method, path] of PATHS) {
    assert.equal(await codeOf(await send(user.id, method, path, true)), null, `${method} ${path} once admitted`);
  }
});

test("when admission cannot be read the push-bot call is a 500, and nothing answers it", { skip: SKIP }, async () => {
  const user = await db!.person("FREE");
  const res = await send(user.id, "GET", "/bots", true, "FROM bot_access");
  assert.equal(res.status, 500);
  const body = await res.text();
  assert.match(body, /INTERNAL/);
  assert.doesNotMatch(body, /probe|"data"/);
});
