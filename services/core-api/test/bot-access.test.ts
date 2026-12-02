import assert from "node:assert/strict";
import { test } from "node:test";

import { isBotApi, isBotClient, isReviewLogin, isStaffPhone, newInviteCode, parseInviteCode } from "../src/bot-access.ts";
import type { CoreEnv } from "../src/types.ts";

const REVIEW: CoreEnv = { APP_ENV: "production", BOT_REVIEW_PHONE: "+821055550000", BOT_REVIEW_CODE: "246810" };

test("the review code opens only the review phone, only in production", () => {
  assert.equal(isReviewLogin(REVIEW, "+821055550000", "246810"), true);
  assert.equal(isReviewLogin(REVIEW, "+821055550001", "246810"), false);
  assert.equal(isReviewLogin(REVIEW, "+821055550000", "246811"), false);
  assert.equal(isReviewLogin({ ...REVIEW, APP_ENV: "development" }, "+821055550000", "246810"), false);
  assert.equal(isReviewLogin({ ...REVIEW, APP_ENV: undefined }, "+821055550000", "246810"), false);
  assert.equal(isReviewLogin({ ...REVIEW, BOT_REVIEW_CODE: "" }, "+821055550000", ""), false);
  assert.equal(isReviewLogin({ ...REVIEW, BOT_REVIEW_PHONE: "" }, "", "246810"), false);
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

const request = (value?: string) => new Request("https://core.example", value ? { headers: { "x-client-app": value } } : {});

test("only the push-bot header and the Bot API paths are gated", () => {
  assert.equal(isBotClient(request("push-bot")), true);
  assert.equal(isBotClient(request(" Push-Bot ")), true);
  assert.equal(isBotClient(request("push")), false);
  assert.equal(isBotClient(request()), false);
  assert.equal(isBotApi("/api/v1/bots"), true);
  assert.equal(isBotApi("/api/v1/bots/push/messages"), true);
  assert.equal(isBotApi("/api/v1/botsx"), false);
  assert.equal(isBotApi("/api/v1/me/bot-access"), false);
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
