// Somebody who just paid reads the new plan at once. Real routes on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { isJsonObject } from "../src/json.ts";
import { NEWEST_TERMS_VERSION } from "../src/terms-versions.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi, Reply } from "../test-support/live-api.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let api: LiveApi;
before(async () => {
  if (URL_) {api = await liveApi(URL_, { APP_ENV: "production", OWN_CODE_KEYS_ENABLED: "true", TERMS_1_4_PUBLISHED_ON: "2026-01-01" });}
});
after(async () => { await api?.pg.close(); });

type Seen = Reply["data"][string];
const PATHS: ReadonlyArray<readonly [string, (reply: Reply) => Seen, Seen, Seen]> = [
  ["/billing", (reply) => reply.data.plan, "FREE", "PRO"],
  ["/me/code-limits", (reply) => isJsonObject(reply.data.ownKey), false, true],
  ["/me/code-keys", (reply) => reply.data.reason, "PLAN_REQUIRED", null],
  ["/me/bot-access", (reply) => reply.data.status, "WAITLISTED", "ADMITTED"],
];

test("after a purchase the next read of each plan answer has the new plan", skip, async () => {
  const id = randomUUID();
  await api.run("INSERT INTO users (id, provider, provider_subject, display_name, phone) VALUES ($1::uuid, 'test', $1::uuid::text, '사람', $2)",
    [id, `+8210${String(randomInt(100_000_000)).padStart(8, "0")}`]);
  await api.run("INSERT INTO user_consents (user_id, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1,$2,now(),now(),now())", [id, NEWEST_TERMS_VERSION]);
  await api.run("INSERT INTO bot_access (user_id, status, created_at) VALUES ($1, 'WAITLISTED', now())", [id]);
  const token = (await api.session(id)).access;
  const read = (path: string): Promise<Reply> => api.call("GET", path, { token });

  for (const [path, seen, old] of PATHS) {assert.equal(seen(await read(path)), old, path);}
  await api.run("UPDATE users SET plan = 'PRO' WHERE id = $1", [id]);
  for (const [path, seen, , fresh] of PATHS) {assert.equal(seen(await read(path)), fresh, path);}
});
