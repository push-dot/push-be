// What core ends or takes away is closed on the gateway at once. Two apps over one migrated Postgres
// (BILLING_PG_URL; CI test-db sets it): core makes the change, the gateway answers the read.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { handle, resetLimits } from "../src/handler.ts";
import type { FrontEnv } from "../src/handler.ts";
import type { LiveApi } from "../../core-api/test-support/live-api.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let api: LiveApi;
before(async () => { if (URL_) {api = await (await import("../../core-api/test-support/live-api.ts")).liveApi(URL_, { APP_ENV: "production" });} });
after(async () => { await api?.pg.close(); });

const list = (token: string, search = ""): Promise<Response> => {
  const env: FrontEnv = { DATABASE_URL: URL_ ?? "", APP_ENV: "production", CORE: { async fetch() { throw new Error("core should not be called"); } } };
  return handle(new Request(`https://push-be.example/api/v1/conversations${search}`, { headers: { authorization: `Bearer ${token}` } }),
    env, { query: async (sql, params) => (await api.pg.query(sql, params)).rows, sleep: async () => {}, now: () => new Date() });
};

/** Two reads: the second runs on the rate lease the first one took. */
const readTwice = async (token: string, search = ""): Promise<void> => {
  resetLimits();
  assert.equal((await list(token, search)).status, 200);
  assert.equal((await list(token, search)).status, 200);
};

test("a sign-in that core ended reads no conversations", skip, async (t) => {
  const { agreedPerson, SIGN_IN_ENDS } = await import("../../core-api/test-support/sign-in-ends.ts");
  for (const [name, end] of SIGN_IN_ENDS) {
    await t.test(name, async () => {
      const userId = await agreedPerson(api);
      const device = await api.session(userId);
      await readTwice(device.access);
      // Core counts its own calls from zero; the gateway keeps the lease it holds.
      const ended = await end(api, userId, device);
      assert.ok(ended < 300, `not ended: ${ended}`);
      assert.equal((await list(device.access)).status, 401);
    });
  }
});

test("a removed member reads the company conversations no more", skip, async () => {
  const { agreedPerson } = await import("../../core-api/test-support/sign-in-ends.ts");
  const [admin, member, company] = [await agreedPerson(api, true), await agreedPerson(api, true), randomUUID()];
  await api.run("INSERT INTO companies (id, name, verified_at) VALUES ($1, 'co', now())", [company]);
  await api.run("INSERT INTO company_members (company_id, user_id, role, created_at) VALUES ($1,$2,'ADMIN',now()), ($1,$3,'MEMBER',now())", [company, admin, member]);
  const token = (await api.session(member)).access;
  await readTwice(token, "?audience=EMPLOYER");
  assert.equal((await api.call("DELETE", `/companies/me/members/${member}`, { token: (await api.session(admin)).access })).status, 204);
  assert.equal((await list(token, "?audience=EMPLOYER")).status, 403);
});
