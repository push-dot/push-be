// A person who has just agreed to the terms is refused no read. Real routes on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi, Reply } from "../test-support/live-api.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let api: LiveApi;
before(async () => { if (URL_) {api = await liveApi(URL_, { APP_ENV: "production" });} });
after(async () => { await api?.pg.close(); });

test("the next read after the accept is answered", skip, async () => {
  const id = randomUUID();
  await api.run("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, '사람')", [id]);
  const token = (await api.session(id)).access;
  const read = (): Promise<Reply> => api.call("GET", "/me/notifications/unread", { token });

  assert.equal((await read()).code, "TERMS_REQUIRED");
  const accept = await api.call("PUT", "/me/consents/terms", { token, body: { age14: true, serviceTerms: true, privacy: true } });
  assert.equal(accept.status, 200);
  assert.equal((await read()).status, 200);
});
