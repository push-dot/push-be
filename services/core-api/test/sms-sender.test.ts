import assert from "node:assert/strict";
import { test } from "node:test";

import { createSmsSender, smsConfigured } from "../src/sms/sender.ts";

const API = {
  APP_ENV: "production",
  SMS_API_ORIGIN: "https://dispatch.test/",
  DISPATCH_SECRET: "dispatch-secret",
};

type Call = { url: string; init: RequestInit };

const recorder = (status = 200) => {
  const calls: Array<Call> = [];
  const fetchImpl: typeof fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return new Response("{}", { status });
  };
  return { calls, fetchImpl };
};

const silenced = async (run: () => Promise<void>): Promise<Array<string>> => {
  const lines: Array<string> = [];
  const orig = console.error;
  console.error = (...args: Array<unknown>) => { lines.push(args.map(String).join(" ")); };
  try {
    await run();
  } finally {
    console.error = orig;
  }
  return lines;
};

test("the sms-api origin and secret make sms configured", () => {
  assert.equal(smsConfigured(API), true);
  assert.equal(smsConfigured({ ...API, SMS_API_ORIGIN: "" }), false);
  assert.equal(smsConfigured({ ...API, DISPATCH_SECRET: "" }), false);
  assert.equal(smsConfigured({ APP_ENV: "production", PHONE_SMS_MODE: "log" }), false);
  assert.equal(smsConfigured({ APP_ENV: "development", PHONE_SMS_MODE: "log" }), true);
});

test("send posts the number and text to sms-api with the secret", async () => {
  const { calls, fetchImpl } = recorder();
  await createSmsSender(API, fetchImpl).send("+821012345678", "123456", "send-1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://dispatch.test/sms-api/send");
  assert.equal(calls[0].init.method, "POST");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get("x-push-sms-api-secret"), "dispatch-secret");
  assert.equal(headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { to: "+821012345678", text: "[Push] 인증번호 123456", id: "send-1" });
});

test("send writes an English code when asked", async () => {
  const { calls, fetchImpl } = recorder();
  await createSmsSender(API, fetchImpl).send("+821012345678", "123456", "send-1", "en");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { to: "+821012345678", text: "[Push] Your code is 123456", id: "send-1" });
});

test("send rejects every sms-api failure status", async () => {
  for (const status of [400, 401, 404, 502, 503, 504]) {
    const lines = await silenced(() => assert.rejects(createSmsSender(API, recorder(status).fetchImpl).send("+821012345678", "123456", "send-1")));
    assert.equal(lines.length, 1, `status ${status}`);
  }
});

test("send rejects when sms-api times out or is unreachable", async () => {
  for (const error of [new DOMException("timed out", "TimeoutError"), new TypeError("fetch failed")]) {
    const fetchImpl: typeof fetch = async () => { throw error; };
    const lines = await silenced(() => assert.rejects(createSmsSender(API, fetchImpl).send("+821012345678", "123456", "send-1"), error));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].endsWith("for send send-1"), true);
  }
});

test("a failure log names the send, and never the number or the code", async () => {
  const lines = await silenced(() => assert.rejects(createSmsSender(API, recorder(502).fetchImpl).send("+821012345678", "123456", "send-1")));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes("123456"), false);
  assert.equal(lines[0].includes("+821"), false);
  assert.equal(lines[0].includes("78"), false);
  assert.equal(lines[0].includes("send-1"), true);
});

test("without sms-api only development log mode sends", async () => {
  const { calls, fetchImpl } = recorder();
  await assert.rejects(createSmsSender({ APP_ENV: "production" }, fetchImpl).send("+821012345678", "123456", "send-1"), /sms not configured/);
  assert.equal(calls.length, 0);
});
