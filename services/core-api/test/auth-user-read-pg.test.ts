// A change made through one server instance is seen by the next request on another. Real routes on a migrated
// Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { agreedPerson, SIGN_IN_ENDS } from "../test-support/sign-in-ends.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi } from "../test-support/live-api.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let api: LiveApi;
before(async () => { if (URL_) {api = await liveApi(URL_, { APP_ENV: "production" });} });
after(async () => { await api?.pg.close(); });

const unread = (token: string) => api.call("GET", "/me/notifications/unread", { token });

for (const [name, end] of SIGN_IN_ENDS) {
  test(`after ${name} the next read is a 401`, skip, async () => {
    const userId = await agreedPerson(api);
    const device = await api.session(userId);
    assert.equal((await unread(device.access)).status, 200);
    const ended = await end(api, userId, device);
    assert.ok(ended < 300, `not ended: ${ended}`);
    assert.equal((await unread(device.access)).status, 401);
  });
}

test("a removed member reads the company ledger no more", skip, async () => {
  const [admin, member, company] = [await agreedPerson(api, true), await agreedPerson(api, true), randomUUID()];
  await api.run("INSERT INTO companies (id, name, verified_at) VALUES ($1, 'co', now())", [company]);
  await api.run("INSERT INTO company_members (company_id, user_id, role, created_at) VALUES ($1,$2,'ADMIN',now()), ($1,$3,'MEMBER',now())", [company, admin, member]);
  const token = (await api.session(member)).access;
  const ledger = () => api.call("GET", "/billing/ledger", { token });
  assert.equal((await ledger()).status, 200);
  assert.equal((await api.call("DELETE", `/companies/me/members/${member}`, { token: (await api.session(admin)).access })).status, 204);
  assert.equal((await ledger()).status, 404);
});

test("a bought plan gives the new bot limit on the next read", skip, async () => {
  const userId = await agreedPerson(api);
  const token = (await api.session(userId)).access;
  const plan = async () => {
    const { body } = await api.call("GET", "/bots", { token });
    return JSON.stringify(body.limit);
  };
  assert.match(await plan(), /"plan":"FREE","max":3/);
  await api.run("UPDATE users SET plan = 'PRO' WHERE id = $1", [userId]);
  assert.match(await plan(), /"plan":"PRO","max":20/);
});

test("one request reads its user exactly once", skip, async () => {
  const token = (await api.session(await agreedPerson(api))).access;
  let reads = 0;
  const counted = { query: (text: string, params?: Array<unknown>) => {
    if (text.includes("FROM access_tokens t JOIN users")) {reads += 1;}
    return text.includes("rate_limits") ? Promise.resolve({ rows: [{ hits: 1 }], rowCount: 1 }) : api.pg.query(text, params);
  } };
  for (const [method, path] of [["GET", "/me/notifications/unread"], ["GET", "/billing"], ["PUT", "/me/consents/terms"]]) {
    reads = 0;
    await api.call(method, path, { token, deps: counted, body: method === "PUT" ? { age14: true, serviceTerms: true, privacy: true } : undefined });
    assert.equal(reads, 1, `${method} ${path}`);
  }
});
