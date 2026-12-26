// The applicant's consent to give the application to the company. Real Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { applyConsentOf } from "../src/apply-consent.ts";
import { HttpError } from "../src/http.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const AGREED = { agreed: true, version: "1.0" };
const REQUIRED = { env: { APPLY_CONSENT_REQUIRED: "true" } };
const applications = async (user: Person) =>
  (await db!.pg.query("SELECT company_consent_version AS version, company_consented_at AS at, applied_at FROM applications WHERE user_id = $1::uuid", [user.id])).rows;

test("the consent is stored with the application, and an older client without it can still apply", { skip }, async () => {
  const user = await db!.person("FREE");
  const [first, second] = [await db!.posting("동의회사"), await db!.posting("옛앱회사")];
  const applied = await db!.call(user, "POST", `/postings/${first}/apply`, { companyConsent: AGREED });
  assert.equal(applied.status, 201);
  const [row] = await applications(user);
  assert.equal(row.version, "1.0");
  assert.deepEqual(row.at, row.applied_at);
  assert.deepEqual(applied.data.companyConsent, { version: "1.0", agreedAt: applied.data.appliedAt });

  const inList = await db!.call(user, "GET", `/applications/${applied.data.id}`);
  assert.deepEqual(inList.data.companyConsent, applied.data.companyConsent);
  const noted = await db!.call(user, "PATCH", `/applications/${applied.data.id}`, { expectedRevision: 1, notes: "메모" });
  assert.equal(noted.status, 200);
  assert.deepEqual(noted.data.companyConsent, applied.data.companyConsent);

  // Applying again answers the stored application and writes no new consent.
  const again = await db!.call(user, "POST", `/postings/${first}/apply`, {}, {}, REQUIRED);
  assert.equal(again.status, 201);
  assert.deepEqual(again.data.companyConsent, applied.data.companyConsent);

  const errors: Array<string> = [];
  const old = await db!.call(user, "POST", `/postings/${second}/apply`, {}, { capture: (error) => { errors.push(String(error)); } });
  assert.equal(old.status, 201, `${old.status} ${old.error?.code}; server: ${errors.join(" | ") || "no error"}`);
  assert.equal(old.data.companyConsent, null);
});

test("no application is made without the consent once it is required, or with one that is not a yes", { skip }, async () => {
  const user = await db!.person("FREE");
  const posting = await db!.posting("거절회사");
  for (const [body, options] of [[{}, REQUIRED], [{ companyConsent: { agreed: false, version: "1.0" } }, {}], [{ companyConsent: null }, {}]] as const) {
    const res = await db!.call(user, "POST", `/postings/${posting}/apply`, body, {}, options);
    assert.equal(res.status, 403);
    assert.equal(res.error?.code, "APPLY_CONSENT_REQUIRED");
    assert.equal(res.error?.details.version, "1.0");
  }
  const unknown = await db!.call(user, "POST", `/postings/${posting}/apply`, { companyConsent: { agreed: true, version: "9.0" } });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.error?.details.field, "companyConsent.version");
  assert.deepEqual(await applications(user), []);

  const agreed = await db!.call(user, "POST", `/postings/${posting}/apply`, { companyConsent: AGREED }, {}, REQUIRED);
  assert.equal(agreed.status, 201);
});

test("a withdrawn application is final: applying again says so and stores nothing", { skip }, async () => {
  const user = await db!.person("FREE");
  const posting = await db!.posting("취소회사");
  const flags = async () => {
    const { data } = await db!.call(user, "GET", `/postings/${posting}`);
    return [data.applied, data.applicationWithdrawn];
  };
  assert.deepEqual(await flags(), [false, false]);
  const applied = await db!.call(user, "POST", `/postings/${posting}/apply`, {});
  assert.equal(applied.status, 201);
  assert.deepEqual(await flags(), [true, false]);
  const withdrawn = await db!.call(user, "PATCH", `/applications/${applied.data.id}`, { expectedRevision: 1, stage: "WITHDRAWN" });
  assert.equal(withdrawn.status, 200);
  assert.deepEqual(await flags(), [true, true]);
  const listed = await db!.call(user, "GET", "/postings?q=" + encodeURIComponent("취소회사"));
  assert.match(JSON.stringify(listed.data), /"applicationWithdrawn":true/);

  const before = await applications(user);
  const again = await db!.call(user, "POST", `/postings/${posting}/apply`, { companyConsent: AGREED });
  assert.equal(again.status, 409);
  assert.equal(again.error?.code, "APPLICATION_WITHDRAWN");
  assert.deepEqual(await applications(user), before);
  assert.equal(before[0].version, null);
});

test("an example posting says so and takes no application", { skip }, async () => {
  const user = await db!.person("FREE");
  const [sample, real] = [await db!.posting("예시회사"), await db!.posting("진짜회사")];
  await db!.pg.query("UPDATE job_postings SET is_sample = true WHERE id = $1::uuid", [sample]);
  const refused = await db!.call(user, "POST", `/postings/${sample}/apply`, { companyConsent: AGREED });
  assert.equal(refused.status, 409);
  assert.equal(refused.error?.code, "SAMPLE_POSTING");
  const english = await db!.call(user, "POST", `/postings/${sample}/apply`, { companyConsent: AGREED }, {}, { headers: { "accept-language": "en-US" } });
  assert.match(JSON.stringify(english.body), /This is a sample posting, so you can't apply/);
  assert.deepEqual(await applications(user), []);
  assert.equal((await db!.call(user, "GET", `/postings/${sample}`)).data.isSample, true);
  assert.equal((await db!.call(user, "GET", `/postings/${real}`)).data.isSample, false);
  const listed = await db!.call(user, "GET", "/postings?q=" + encodeURIComponent("예시회사"));
  assert.match(JSON.stringify(listed.data), /"isSample":true/);
});

const refusal = (locale: string): string => {
  try {
    applyConsentOf(undefined, { APPLY_CONSENT_REQUIRED: "true" }, "p1", locale);
  } catch (error) {
    return error instanceof HttpError ? error.message : "";
  }
  return "";
};

test("the refusal names the posting page in the user's language", () => {
  assert.equal(refusal("ko"), "웹에서 지원해 주세요. https://push.devcyjoon.tech/postings/p1");
  assert.equal(refusal("en"), "Please apply on the web. https://push.devcyjoon.tech/postings/p1");
});
