// TEST_MAIL_KEEP: staging keeps the mails of made-up addresses; anywhere else the worker answers nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import worker, { HOURLY_CRON } from "../src/index.ts";
import { createMailer } from "../src/mail/mailer.ts";
import { isMadeUp } from "../src/mail/test-mail.ts";
import { recorder } from "../test-support/recorder.ts";

const mail = (to: string) => ({ to, subject: "s", text: "code 123456", html: "<p>x</p>", idempotencyKey: "k" });

const sending = async (keep: string | undefined, to: string) => {
  const db = recorder();
  const requests: Array<{ url: string; body: unknown; headers: unknown }> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), body: init?.body, headers: init?.headers });
    return new Response("{}");
  };
  const env = { RESEND_API_KEY: "key", MAIL_FROM: "from@push.test", APP_ENV: "development", TEST_MAIL_KEEP: keep };
  await createMailer(env, { query: db.query, fetch: fetchImpl }).send(mail(to));
  return { db, requests };
};

test("made-up addresses and their look-alikes", () => {
  for (const address of ["x@push-test.invalid", " X@Push-Test.INVALID ", "x@a.push-test.invalid", "a@b@push-test.invalid"]) {
    assert.equal(isMadeUp(address), true, address);
  }
  for (const address of ["x@push-test.invalid.com", "x@notpush-test.invalid", "push-test.invalid", "push-test.invalid@example.com", "x@example.com"]) {
    assert.equal(isMadeUp(address), false, address);
  }
});

test("with the setting on a made-up address is kept and nothing goes to Resend", async () => {
  const { db, requests } = await sending("true", "x@push-test.invalid");
  assert.equal(requests.length, 0);
  const insert = db.calls.find((call) => call.sql.startsWith("INSERT INTO test_mails"));
  assert.deepEqual(insert?.params.slice(1), ["x@push-test.invalid", "s", "code 123456"]);
});

test("every other mail goes to Resend as before", async () => {
  const plain = await sending(undefined, "x@example.com");
  for (const [keep, to] of [["true", "x@example.com"], ["1", "x@push-test.invalid"], [undefined, "x@push-test.invalid"]] as const) {
    const { db, requests } = await sending(keep, to);
    assert.equal(db.calls.length, 0);
    assert.deepEqual(requests, [{ ...plain.requests[0], body: String(plain.requests[0].body).replace("x@example.com", to) }]);
  }
});

for (const appEnv of ["production", undefined, "staging"]) {
  test(`with the setting on and APP_ENV ${appEnv ?? "missing"} the worker answers no request`, async () => {
    const env = { TEST_MAIL_KEEP: "true", APP_ENV: appEnv };
    for (const path of ["/health", "/api/v1/plans"]) {
      await assert.rejects(worker.fetch(new Request(`https://core.example${path}`), env), /^Error: TEST_MAIL_KEEP is for staging only$/);
    }
    await assert.rejects(worker.scheduled({ cron: HOURLY_CRON, scheduledTime: Date.now() }, env, { waitUntil: () => {} }), /TEST_MAIL_KEEP is for staging only/);
  });
}

test("with the setting on in development the worker answers", async () => {
  const res = await worker.fetch(new Request("https://core.example/health"), { TEST_MAIL_KEEP: "true", APP_ENV: "development" });
  // Core has no /health route: without a session it answers 401.
  assert.equal(res.status, 401);
});

const purges = async (keep: string | undefined): Promise<boolean> => {
  const errors: Array<string> = [];
  const original = console.error;
  console.error = (...args: Array<unknown>) => { errors.push(args.map(String).join(" ")); };
  try {
    const pending: Array<Promise<unknown>> = [];
    await worker.scheduled({ cron: HOURLY_CRON, scheduledTime: Date.now() }, { APP_ENV: "development", TEST_MAIL_KEEP: keep }, { waitUntil: (promise) => pending.push(promise) });
    await Promise.all(pending);
  } finally {
    console.error = original;
  }
  return errors.some((line) => line.startsWith("scheduled test mail purge threw"));
};
test("the hourly job purges kept mails only with the setting on", async () => {
  assert.equal(await purges("true"), true);
  assert.equal(await purges(undefined), false);
});

test("wrangler.jsonc sets TEST_MAIL_KEEP for staging alone", () => {
  const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").replaceAll(/^\s*\/\/.*$/gm, "");
  assert.equal(config.match(/TEST_MAIL_KEEP/g)?.length, 1);
  assert.match(config.slice(config.indexOf('"env"')), /"staging": \{[\s\S]*?"vars": \{[^}]*"TEST_MAIL_KEEP": "true"/);
});

test("wrangler.jsonc gives staging and production their own https APP_WEB_ORIGIN", () => {
  const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").replaceAll(/^\s*\/\/.*$/gm, "");
  const env = config.indexOf('"env"');
  const production = /"APP_WEB_ORIGIN": "(https:\/\/[^"]+)"/.exec(config.slice(0, env))?.[1];
  const staging = /"staging": \{[\s\S]*?"vars": \{[^}]*"APP_WEB_ORIGIN": "(https:\/\/[^"]+)"/.exec(config.slice(env))?.[1];
  assert.ok(production);
  assert.ok(staging);
  assert.notEqual(staging, production);
});
