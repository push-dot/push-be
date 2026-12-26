// The whole request path on a migrated Postgres, with real sessions. Only the rate limit is faked.
import { randomInt, randomUUID } from "node:crypto";

import type { Query, Row } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import { isJsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { livePg } from "../test/parity/pg.ts";
import type { LivePg } from "../test/parity/pg.ts";

export type Reply = { status: number; code: string | undefined; data: Row; body: Row };

export const liveApi = async (url: string, env: CoreEnv) => {
  const pg: LivePg = await livePg(url, 20);
  const query: Query = (sql, params) => (sql.includes("rate_limits") ? Promise.resolve({ rows: [{ hits: 1 }], rowCount: 1 }) : pg.query(sql, params));
  const run = async (sql: string, params: Array<unknown> = []): Promise<Array<Row>> => (await pg.query(sql, params)).rows;

  const call = async (method: string, path: string, { body, token, deps, key }: { body?: unknown; token?: string; deps?: Partial<Deps>; key?: string } = {}): Promise<Reply> => {
    resetLimits();
    const headers = new Headers({ "content-type": "application/json", "cf-connecting-ip": `10.${randomInt(250)}.${randomInt(250)}.${randomInt(250)}` });
    if (token) {headers.set("authorization", `Bearer ${token}`);}
    if (method === "POST") {headers.set("idempotency-key", key ?? randomUUID());}
    const res = await handle(new Request("https://core.example/api/v1" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env,
      { query, transaction: pg.transaction, fetch: async () => new Response(null, { status: 204 }), ...deps });
    const text = await res.text();
    const parsed: unknown = JSON.parse(text || "{}");
    const json = isJsonObject(parsed) ? parsed : {};
    return { status: res.status, code: isJsonObject(json.error) ? String(json.error.code) : undefined, data: isJsonObject(json.data) ? json.data : {}, body: json };
  };

  /** A signed-in device of this user: the two tokens, stored as the sign-in stores them. */
  const session = async (userId: string) => {
    const access = randomUUID();
    const refresh = randomUUID();
    const refreshId = randomUUID();
    await run("INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, login_at) VALUES ($1,$2,$3, now() + interval '30 days', now())", [refreshId, userId, await sha256Hex(refresh)]);
    await run("INSERT INTO access_tokens (id, user_id, token_hash, refresh_token_id, expires_at) VALUES ($1,$2,$3,$4, now() + interval '1 hour')", [randomUUID(), userId, await sha256Hex(access), refreshId]);
    return { access, refresh, refreshId };
  };

  return { pg, run, call, session };
};

export type LiveApi = Awaited<ReturnType<typeof liveApi>>;
