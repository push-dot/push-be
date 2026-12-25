// The server watch with a fake clock, fake waits and fake servers; its state on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

import type { Query } from "../src/db.ts";
import { watchServers } from "../src/server-watch.ts";
import type { CoreEnv } from "../src/types.ts";
import { livePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";
const DISPATCH = "https://dispatch.test";
const AI = "https://ai.test";
const ENV: CoreEnv = {
  APP_ENV: "production", DISPATCH_ORIGIN: DISPATCH, AI_ORIGIN: AI + "/",
  ALERT_EMAIL_TO: "ops@push.app", MAIL_FROM: "noreply@push.app", RESEND_API_KEY: "test-key",
};
const START = Date.parse("2026-12-25T05:00:00Z");
const MINUTE = 60_000;
const CLEAR = "DELETE FROM ops_alerts WHERE kind IN ('server_down', 'server_back')";

let pg: Awaited<ReturnType<typeof livePg>> | undefined;
before(async () => { if (URL_) {pg = await livePg(URL_, 2);} });
beforeEach(async () => { await pg?.query(CLEAR); });
after(async () => { await pg?.query(CLEAR); await pg?.close(); });

const noDatabase: Query = async () => { throw new Error("database away"); };

/** One cron run, `minutes` after the start. `down` lists the origins that do not answer; `failures` fails only the first tries. */
const run = async (minutes: number, opts: { down?: Array<string>; failures?: number; env?: CoreEnv; query?: Query } = {}) => {
  const mails: Array<{ subject: string; text: string; key: string }> = [];
  const waits: Array<number> = [];
  const tries: Array<string> = [];
  let failures = opts.failures ?? 0;
  const http: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://api.resend.com/emails") {
      const body: { subject: string; text: string } = JSON.parse(String(init?.body));
      mails.push({ subject: body.subject, text: body.text, key: String(new Headers(init?.headers).get("idempotency-key")) });
      return Response.json({ id: "mail" });
    }
    tries.push(url);
    if (failures > 0) {
      failures -= 1;
      throw new Error("no answer");
    }
    return new Response("ok", { status: (opts.down ?? []).some((origin) => url.startsWith(origin)) ? 503 : 200 });
  };
  const query = opts.query ?? pg?.query;
  assert.ok(query);
  await watchServers(
    { env: opts.env ?? ENV, deps: { query, fetch: http }, now: new Date(START + minutes * MINUTE) },
    async (ms) => { waits.push(ms); });
  return { mails, waits, tries };
};

const rows = async (): Promise<Array<string>> => (await pg!.query(
  "SELECT kind FROM ops_alerts WHERE kind IN ('server_down', 'server_back') ORDER BY created_at")).rows.map((row) => String(row.kind));

test("servers that answer leave no row and send no mail, also after one failed try", { skip: SKIP }, async () => {
  const healthy = await run(0);
  assert.deepEqual(healthy.tries.sort(), [AI + "/healthz", DISPATCH + "/healthz"]);
  assert.deepEqual(healthy.waits, []);
  const blip = await run(15, { failures: 1 });
  assert.deepEqual(blip.waits, [30_000]);
  assert.deepEqual([...healthy.mails, ...blip.mails], []);
  assert.deepEqual(await rows(), []);
});

test("an outage mails once, again after two hours, once when it ends and once when it starts again", { skip: SKIP }, async () => {
  const down = [AI, DISPATCH];
  const first = await run(0, { down });
  assert.deepEqual(first.waits.sort((a, b) => a - b), [30_000, 30_000, 60_000, 60_000]);
  assert.equal(first.mails[0]?.subject, "[push-be] AI 서버가 응답하지 않아요");
  assert.match(first.mails[0]?.text ?? "", /2026-12-25 14:00\(KST\)부터/);
  assert.doesNotMatch(first.mails[0]?.text ?? "", /https?:/);
  assert.equal((await run(15, { down })).mails.length, 0);
  assert.equal((await run(105, { down })).mails.length, 0);
  const again = await run(120, { down });
  assert.equal(again.mails.length, 1);
  assert.match(again.mails[0]?.text ?? "", /14:00\(KST\)부터/);
  const back = await run(135);
  assert.equal(back.mails[0]?.subject, "[push-be] AI 서버가 다시 응답해요");
  assert.match(back.mails[0]?.text ?? "", /14:00\(KST\)부터/);
  assert.equal((await run(150)).mails.length, 0);
  const relapse = await run(165, { down });
  assert.equal(relapse.mails.length, 1);
  assert.match(relapse.mails[0]?.text ?? "", /16:45\(KST\)부터/);
  assert.notEqual(relapse.mails[0]?.key, again.mails[0]?.key);
  assert.deepEqual(await rows(), ["server_down", "server_down", "server_back", "server_down"]);
});

test("the mail names only the server that does not answer", { skip: SKIP }, async () => {
  for (const [minutes, origin, named, other] of [
    [0, AI, "push-bot", "dispatcher"],
    [180, DISPATCH, "dispatcher", "push-bot"],
  ] as const) {
    const { mails } = await run(minutes, { down: [origin] });
    assert.ok(mails[0]?.text.includes(named));
    assert.ok(!mails[0]?.text.includes(other));
  }
});

test("a production mail is [push-be]", { skip: SKIP }, async () => {
  const { mails } = await run(0, { down: [AI], env: { ...ENV, SENTRY_ENVIRONMENT: "production" } });
  assert.equal(mails[0]?.subject, "[push-be] AI 서버가 응답하지 않아요");
});

test("a staging mail is [push-be staging], under a key production does not use", { skip: SKIP }, async () => {
  const production = await run(0, { down: [AI] });
  await pg!.query(CLEAR);
  const staging = await run(0, { down: [AI], env: { ...ENV, APP_ENV: "development", SENTRY_ENVIRONMENT: "staging" } });
  assert.equal(staging.mails[0]?.subject, "[push-be staging] AI 서버가 응답하지 않아요");
  assert.notEqual(staging.mails[0]?.key, production.mails[0]?.key);
});

test("without ALERT_EMAIL_TO the row is written and no mail goes out", { skip: SKIP }, async () => {
  const { mails } = await run(0, { down: [AI], env: { ...ENV, ALERT_EMAIL_TO: "" } });
  assert.deepEqual(mails, []);
  assert.deepEqual(await rows(), ["server_down"]);
});

test("with the database away the mail still goes out, under one key and one text an hour", async (t) => {
  t.mock.method(console, "error", () => {});
  const down = { down: [AI], query: noDatabase };
  const [first, second, later] = [await run(0, down), await run(15, down), await run(60, down)];
  assert.equal(first.mails.length, 1);
  assert.deepEqual(second.mails, first.mails);
  assert.notEqual(later.mails[0]?.key, first.mails[0]?.key);
  assert.deepEqual((await run(0, { query: noDatabase })).mails, []);
});
