// Two server instances, each with its own auth cache. A person agrees to the terms through one, and the other
// refuses no read after that. Real routes on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { AuthCache } from "../src/auth-cache.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi, Reply } from "../test-support/live-api.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let api: LiveApi;
before(async () => { if (URL_) {api = await liveApi(URL_, { APP_ENV: "production" });} });
after(async () => { await api?.pg.close(); });

test("the accept goes to one instance, and the next read on the other is answered", skip, async () => {
  const id = randomUUID();
  await api.run("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, '사람')", [id]);
  const token = (await api.session(id)).access;
  const [first, second] = [new AuthCache(), new AuthCache()];
  const read = (authCache: AuthCache): Promise<Reply> => api.call("GET", "/me/notifications/unread", { token, deps: { authCache } });

  for (const cache of [first, second]) {assert.equal((await read(cache)).code, "TERMS_REQUIRED");}
  const accept = await api.call("PUT", "/me/consents/terms", { token, body: { age14: true, serviceTerms: true, privacy: true }, deps: { authCache: first } });
  assert.equal(accept.status, 200);
  assert.equal((await read(second)).status, 200);
  assert.equal(second.size, 1, "a user with no step before them is kept as before");
});
