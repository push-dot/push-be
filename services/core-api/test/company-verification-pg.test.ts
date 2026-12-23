// 개인 기업 회원: a personal account verifies its company mail, the domain links to a business-verified company
// through that company's employer logins, and 회사 숨기기 compares the verified domains. Real Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Row } from "../src/db.ts";
import type { Mail } from "../src/mail/mailer.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
const owners: Array<string> = [];
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => {
  if (db) {
    await db.pg.query("DELETE FROM user_settings WHERE user_id = ANY($1::uuid[])", [owners]);
    await db.pg.query("DELETE FROM profiles WHERE user_id = ANY($1::uuid[])", [owners]);
  }
  await db?.close();
});

const mailTo = (mails: Array<Mail>) => ({ mailer: { send: async (mail: Mail) => { mails.push(mail); } } });
const codeIn = (mail: Mail | undefined): string => /(\d{6})/.exec(mail?.text ?? "")?.[1] ?? "";
const rowsOf = (value: unknown): Array<Row> =>
  (Array.isArray(value) ? value.filter((item): item is Row => typeof item === "object" && item !== null) : []);
const domain = (): string => `co-${crypto.randomUUID().slice(0, 8)}.example`;

/** A personal account with a public, seeking profile that hides from its current company. */
const seeker = async (loginEmail: string | null = null): Promise<Person> => {
  const user = await db!.person("FREE");
  owners.push(user.id);
  await db!.pg.query("UPDATE users SET email = $2 WHERE id = $1", [user.id, loginEmail]);
  await db!.pg.query("INSERT INTO profiles (user_id, headline, career_status) VALUES ($1, 'Backend', 'seeking')", [user.id]);
  await db!.pg.query("INSERT INTO user_settings (user_id, hide_from_current_company) VALUES ($1, true)", [user.id]);
  return user;
};

const verify = async (user: Person, email: string) => {
  const mails: Array<Mail> = [];
  const sent = await db!.call(user, "POST", "/me/company-verification/email", { email }, mailTo(mails));
  assert.equal(sent.status, 202);
  return db!.call(user, "POST", "/me/company-verification", { email, code: codeIn(mails[0]) });
};

const badgeOf = (author: unknown): string | null => {
  if (typeof author !== "object" || author === null || !("verifiedCompany" in author)) {return null;}
  const badge = author.verifiedCompany;
  return typeof badge === "object" && badge !== null && "name" in badge ? String(badge.name) : null;
};

const statusSeenBy = async (viewer: Person, owner: Person) => (await db!.call(viewer, "GET", `/profiles/${owner.id}`)).data.careerStatus;

test("a company mail verifies, links to the verified company and shows the badge", { skip: URL_ ? false : SKIP }, async () => {
  const d = domain();
  const user = await seeker();
  assert.equal((await db!.call(user, "GET", "/me/company-verification")).body.data, null);

  const free = await db!.call(user, "POST", "/me/company-verification/email", { email: "me@gmail.com" });
  assert.equal(free.status, 422);
  assert.equal(free.error?.code, "FREE_MAIL_DOMAIN");

  const unlinked = await verify(user, `Ada@${d}`);
  assert.equal(unlinked.status, 200);
  assert.equal(unlinked.data.emailDomain, d);
  assert.equal(unlinked.data.companyName, null);
  assert.equal(unlinked.data.expired, false);
  assert.equal(Date.parse(String(unlinked.data.expiresAt)) - Date.parse(String(unlinked.data.verifiedAt)) > 364 * 86_400_000, true);
  const viewer = await seeker();
  assert.equal((await db!.call(viewer, "GET", `/profiles/${user.id}`)).data.verifiedCompany, null);

  await db!.employer("확인안된회사", `boss@${d}`, false);
  assert.equal((await db!.call(user, "GET", "/me/company-verification")).data.companyName, null);
  await db!.employer("푸시컴퍼니", `hr@${d}`);
  assert.equal((await db!.call(user, "GET", "/me/company-verification")).data.companyName, "푸시컴퍼니");
  const detail = await db!.call(viewer, "GET", `/profiles/${user.id}`);
  assert.deepEqual(detail.data.verifiedCompany, { name: "푸시컴퍼니" });
  assert.equal(JSON.stringify(detail.data).includes(d), false);
  const listed = await db!.call(viewer, "GET", "/profiles?limit=50");
  const row = rowsOf(listed.body.data).find((item) => item.userId === user.id);
  assert.deepEqual(row?.verifiedCompany ?? null, { name: "푸시컴퍼니" });

  await db!.employer("다른회사", `ceo@${d}`);
  assert.equal((await db!.call(user, "GET", "/me/company-verification")).data.companyName, null);

  assert.equal((await db!.call(user, "DELETE", "/me/company-verification")).status, 204);
  assert.equal((await db!.call(user, "GET", "/me/company-verification")).body.data, null);
});

test("one email verifies one account, and an expired holder lets it go", { skip: URL_ ? false : SKIP }, async () => {
  const email = `same@${domain()}`;
  const first = await seeker();
  assert.equal((await verify(first, email)).status, 200);
  const second = await seeker();
  const taken = await db!.call(second, "POST", "/me/company-verification/email", { email });
  assert.equal(taken.status, 409);
  assert.equal(taken.error?.code, "EMAIL_IN_USE");

  await db!.pg.query("UPDATE personal_company_verifications SET expires_at = now() - interval '1 day' WHERE user_id = $1", [first.id]);
  assert.equal((await db!.call(first, "GET", "/me/company-verification")).data.expired, true);
  assert.equal((await verify(second, email)).status, 200);
  assert.equal((await db!.call(first, "GET", "/me/company-verification")).body.data, null);
});

test("the company code and the contact code keep their own cooldown", { skip: URL_ ? false : SKIP }, async () => {
  const user = await seeker();
  const mails: Array<Mail> = [];
  assert.equal((await db!.call(user, "POST", "/me/contact/email/send", { email: `contact@${domain()}` }, mailTo(mails))).status, 202);
  const company = `work@${domain()}`;
  assert.equal((await db!.call(user, "POST", "/me/company-verification/email", { email: company }, mailTo(mails))).status, 202);
  assert.equal((await db!.call(user, "POST", "/me/company-verification/email", { email: company }, mailTo(mails))).status, 429);
  const contactCode = codeIn(mails[0]);
  const wrongPurpose = await db!.call(user, "POST", "/me/company-verification", { email: company, code: contactCode });
  assert.equal(wrongPurpose.status, 400);
  assert.equal((await db!.call(user, "POST", "/me/company-verification", { email: company, code: codeIn(mails[1]) })).status, 200);
});

test("회사 숨기기 compares verified domains, else login mail domains, and an expired verification does not count", { skip: URL_ ? false : SKIP }, async () => {
  const d = domain();
  const owner = await seeker("owner@gmail.com");
  const colleague = await seeker();
  const unverified = await seeker(`lurker@${d}`);
  await verify(owner, `owner@${d}`);
  await verify(colleague, `colleague@${d}`);
  const boss = await db!.employer("숨김회사", `boss@${d}`);
  const outsider = await db!.employer("남의회사", `hr@${domain()}`);

  assert.equal(await statusSeenBy(colleague, owner), null);
  assert.equal(await statusSeenBy(boss, owner), null);
  assert.equal(await statusSeenBy(unverified, owner), null);
  assert.equal(await statusSeenBy(owner, unverified), null);
  assert.equal(await statusSeenBy(outsider, owner), "seeking");
  for (const viewer of [colleague, unverified]) {
    const filtered = await db!.call(viewer, "GET", "/profiles?status=seeking&limit=50");
    assert.equal(rowsOf(filtered.body.data).some((item) => item.userId === owner.id), false);
  }
  // A public mail domain is no company.
  assert.equal(await statusSeenBy(await seeker(`a-${crypto.randomUUID()}@naver.com`), await seeker(`b-${crypto.randomUUID()}@naver.com`)), "seeking");

  await db!.pg.query("UPDATE personal_company_verifications SET expires_at = now() - interval '1 day' WHERE user_id = $1", [owner.id]);
  assert.equal(await statusSeenBy(boss, owner), "seeking");
  assert.equal((await db!.call(colleague, "GET", `/profiles/${owner.id}`)).data.verifiedCompany, null);

  await db!.pg.query("UPDATE personal_company_verifications SET expires_at = now() + interval '1 day' WHERE user_id = $1", [owner.id]);
  await db!.pg.query("UPDATE personal_company_verifications SET expires_at = now() - interval '1 day' WHERE user_id = $1", [colleague.id]);
  assert.equal(await statusSeenBy(colleague, owner), "seeking");
});

test("a hidden badge keeps the verification and 회사 숨기기 but drops verifiedCompany everywhere", { skip: URL_ ? false : SKIP }, async () => {
  const d = domain();
  const user = await seeker();
  const viewer = await seeker();
  const colleague = await seeker();
  assert.equal((await db!.call(user, "PATCH", "/me/company-verification", { showBadge: false })).status, 404);
  await verify(user, `badge@${d}`);
  await verify(colleague, `colleague@${d}`);
  await db!.employer("배지회사", `hr@${d}`);
  assert.equal((await db!.call(user, "GET", "/me/company-verification")).data.showBadge, true);

  const bad = await db!.call(user, "PATCH", "/me/company-verification", { showBadge: "no" });
  assert.equal(bad.status, 400);
  assert.equal(bad.error?.code, "VALIDATION_ERROR");

  const hidden = await db!.call(user, "PATCH", "/me/company-verification", { showBadge: false });
  assert.equal(hidden.status, 200);
  assert.equal(hidden.data.showBadge, false);
  assert.equal(hidden.data.companyName, "배지회사");
  assert.equal((await db!.call(viewer, "GET", `/profiles/${user.id}`)).data.verifiedCompany, null);
  assert.equal((await db!.call(user, "GET", "/me/profile")).data.verifiedCompany, null);
  const listed = rowsOf((await db!.call(viewer, "GET", "/profiles?limit=50")).body.data).find((item) => item.userId === user.id);
  assert.equal(listed?.verifiedCompany ?? null, null);
  assert.equal(await statusSeenBy(colleague, user), null);

  const post = await db!.call(user, "POST", "/posts", { category: "daily", title: "배지", body: "숨김" });
  assert.equal(post.status, 201);
  assert.equal(badgeOf(post.data.author), null);

  assert.equal((await db!.call(user, "PATCH", "/me/company-verification", { showBadge: true })).data.showBadge, true);
  assert.deepEqual((await db!.call(viewer, "GET", `/profiles/${user.id}`)).data.verifiedCompany, { name: "배지회사" });
  assert.equal(badgeOf((await db!.call(viewer, "GET", `/posts/${post.data.id}`)).data.author), "배지회사");
  const comment = await db!.call(user, "POST", `/posts/${post.data.id}/comments`, { body: "댓글" });
  assert.equal(badgeOf(comment.data.author), "배지회사");
  const comments = rowsOf((await db!.call(viewer, "GET", `/posts/${post.data.id}/comments`)).body.data);
  assert.deepEqual(comments[0]?.author, comment.data.author);
  await db!.pg.query("DELETE FROM posts WHERE user_id = $1", [user.id]);
});

test("a personal sender needs a live company verification to send an offer", { skip: URL_ ? false : SKIP }, async () => {
  const sender = await seeker();
  const target = await seeker();
  await db!.pg.query("UPDATE profiles SET open_to_offers = true WHERE user_id = $1", [target.id]);
  const refused = await db!.call(sender, "POST", `/profiles/${target.id}/offer`, { message: "커피챗 해요" });
  assert.equal(refused.status, 403);
  assert.equal(refused.error?.code, "COMPANY_NOT_VERIFIED");
  await verify(sender, `sender@${domain()}`);
  assert.equal((await db!.call(sender, "POST", `/profiles/${target.id}/offer`, { message: "커피챗 해요" })).status, 201);
  await db!.pg.query("DELETE FROM offers WHERE sender_id = $1", [sender.id]);
});

test("employers cannot use company verification", { skip: URL_ ? false : SKIP }, async () => {
  const boss = await db!.employer("회사", `boss@${domain()}`);
  assert.equal((await db!.call(boss, "GET", "/me/company-verification")).status, 403);
  assert.equal((await db!.call(boss, "POST", "/me/company-verification/email", { email: `x@${domain()}` })).status, 403);
  assert.equal((await db!.call(boss, "PATCH", "/me/company-verification", { showBadge: false })).status, 403);
  const target = await seeker();
  await db!.pg.query("UPDATE profiles SET open_to_offers = true WHERE user_id = $1", [target.id]);
  const offer = await db!.call(boss, "POST", `/profiles/${target.id}/offer`, { message: "커피챗 해요" });
  assert.notEqual(offer.error?.code, "COMPANY_NOT_VERIFIED");
  await db!.pg.query("DELETE FROM offers WHERE sender_id = $1", [boss.id]);
});
