// An employer sees the posting totals as they are, also on an instance that keeps the totals for job seekers.
// Real routes on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { ReadCache } from "../src/read-cache.ts";
import type { QueryResult } from "../src/db.ts";
import { agreedPerson } from "../test-support/sign-in-ends.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi } from "../test-support/live-api.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let api: LiveApi;
before(async () => { if (URL_) {api = await liveApi(URL_, { APP_ENV: "production", REAL_POSTINGS_ENABLED: "true" });} });
after(async () => { await api?.pg.close(); });

test("an employer who closes a posting on one instance sees the total without it on another", skip, async () => {
  const [employer, company, posting] = [await agreedPerson(api, true), randomUUID(), randomUUID()];
  await api.run("INSERT INTO companies (id, name, verified_at) VALUES ($1, 'co', now())", [company]);
  await api.run("INSERT INTO company_members (company_id, user_id, role, created_at) VALUES ($1,$2,'ADMIN',now())", [company, employer]);
  await api.run("INSERT INTO job_postings (id, company, title, job_category, career_min, location, employment_type, description, company_id, status) VALUES ($1,'co',$2,'dev',0,'Seoul','full_time','d',$3,'OPEN')", [posting, "total-" + posting, company]);
  const boss = (await api.session(employer)).access;
  const seeker = (await api.session(await agreedPerson(api))).access;
  const [first, second] = [new ReadCache<QueryResult>(), new ReadCache<QueryResult>()];
  const total = async (token: string) => {
    const { body } = await api.call("GET", "/postings", { token, deps: { cache: second } });
    return Number(Object(body.page).total);
  };

  const before_ = await total(seeker);
  assert.equal(await total(boss), before_);
  const [row] = await api.run("SELECT revision FROM job_postings WHERE id = $1", [posting]);
  const closed = await api.call("POST", `/postings/${posting}/close`, { token: boss, body: { expectedRevision: Number(row.revision) }, deps: { cache: first } });
  assert.equal(closed.status, 200, closed.code);
  assert.equal(await total(boss), before_ - 1);
  assert.equal(await total(seeker), before_, "a job seeker takes the kept total as before");
});
