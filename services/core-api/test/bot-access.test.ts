import assert from "node:assert/strict";
import { test } from "node:test";

import { directSource, isPaidPlan, isReviewLogin, isStaffPhone, newInviteCode, parseInviteCode } from "../src/bot-access.ts";
import type { CoreEnv } from "../src/types.ts";

const REVIEW: CoreEnv = { APP_ENV: "production", BOT_REVIEW_PHONE: "+821055550000", BOT_REVIEW_CODE: "246810" };

test("the review code opens only the review phone, only in production", async () => {
  assert.equal(await isReviewLogin(REVIEW, "+821055550000", "246810"), true);
  assert.equal(await isReviewLogin(REVIEW, "+821055550001", "246810"), false);
  assert.equal(await isReviewLogin(REVIEW, "+821055550000", "246811"), false);
  assert.equal(await isReviewLogin({ ...REVIEW, APP_ENV: "development" }, "+821055550000", "246810"), false);
  assert.equal(await isReviewLogin({ ...REVIEW, APP_ENV: undefined }, "+821055550000", "246810"), false);
  assert.equal(await isReviewLogin({ ...REVIEW, BOT_REVIEW_CODE: "" }, "+821055550000", ""), false);
  assert.equal(await isReviewLogin({ ...REVIEW, BOT_REVIEW_PHONE: "" }, "", "246810"), false);
});

test("staff are the listed phones plus the review phone", () => {
  const env: CoreEnv = { ...REVIEW, BOT_STAFF_PHONES: " +821011112222 ,+821033334444," };
  assert.equal(isStaffPhone(env, "+821011112222"), true);
  assert.equal(isStaffPhone(env, "+821033334444"), true);
  assert.equal(isStaffPhone(env, "+821055550000"), true);
  assert.equal(isStaffPhone(env, "+821099999999"), false);
  assert.equal(isStaffPhone({ APP_ENV: "development", BOT_REVIEW_PHONE: "+821055550000", BOT_REVIEW_CODE: "1" }, "+821055550000"), false);
  assert.equal(isStaffPhone({}, ""), false);
});

test("invite codes round-trip through the parser", () => {
  const code = newInviteCode();
  assert.match(code, /^[0-9A-Z]{8}$/);
  assert.equal(parseInviteCode(code.toLowerCase()), code);
  assert.equal(parseInviteCode(" ABCDEFGH "), "ABCDEFGH");
  assert.equal(parseInviteCode("ABCDEFGI"), null);
  assert.equal(parseInviteCode("ABC"), null);
  assert.equal(parseInviteCode(12_345_678), null);
});

test("only PRO and ULTRA count as paid", () => {
  for (const plan of ["PRO", "ULTRA", " pro "]) {assert.equal(isPaidPlan(plan), true, plan);}
  for (const plan of ["FREE", "", "BASIC", null, undefined]) {assert.equal(isPaidPlan(plan), false, String(plan));}
});

test("a direct entry is staff, then paid, then the open switch, otherwise none", () => {
  const staff: CoreEnv = { BOT_STAFF_PHONES: "+821011112222" };
  assert.equal(directSource(staff, "+821011112222", "PRO"), "STAFF");
  assert.equal(directSource({}, "+821099999999", "ULTRA"), "PAID");
  assert.equal(directSource({}, "+821099999999", "FREE"), null);
  assert.equal(directSource({ BOT_ACCESS_OPEN: "true" }, "+821099999999", "FREE"), "PUBLIC");
  assert.equal(directSource({ BOT_ACCESS_OPEN: " TRUE " }, "+821099999999", "PRO"), "PAID");
  for (const off of ["false", "1", "", undefined]) {assert.equal(directSource({ BOT_ACCESS_OPEN: off }, "+821099999999", "FREE"), null, String(off));}
});
