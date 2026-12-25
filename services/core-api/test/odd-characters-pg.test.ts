// Text with a character Postgres refuses, through the whole request path on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const ODD = "a\0b \ud83d 😀\n끝";
const STORED = "ab \ufffd 😀\n끝";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const storedText = async (userId: string): Promise<Array<unknown>> =>
  (await db!.pg.query("SELECT text FROM messages WHERE user_id = $1 AND role = 'USER' ORDER BY created_at", [userId])).rows.map((row) => row.text);

test("a bot message holding either is queued and stored without it", { skip: !URL_ && SKIP }, async () => {
  const user = await db!.person("PRO");
  const env = { QUEUE_BACKEND: "redis", MANAGED_AI: "1" };
  const sent = await db!.call(user, "POST", "/bots/push/messages/stream", { text: ODD }, {}, { env });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.deepEqual(await storedText(user.id), [STORED]);
});

test("six typed characters that only look like an escape stay", { skip: !URL_ && SKIP }, async () => {
  const user = await db!.person("PRO");
  const typed = String.raw`\u0000 \ud83d`;
  const sent = await db!.call(user, "POST", "/bots/push/messages/stream", { text: typed }, {}, { env: { QUEUE_BACKEND: "redis", MANAGED_AI: "1" } });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.deepEqual(await storedText(user.id), [typed]);
});

test("a conversation and a post with a zero character are made, and a repeat with the same key gets the same answer", { skip: !URL_ && SKIP }, async () => {
  const user = await db!.person("PRO");
  const options = { headers: { "idempotency-key": crypto.randomUUID() }, realKeys: true };
  const made = await db!.call(user, "POST", "/conversations", { title: "제\0목" }, {}, options);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.data.title, "제목");
  const again = await db!.call(user, "POST", "/conversations", { title: "제\0목" }, {}, options);
  assert.equal(again.data.id, made.data.id);
  // The fingerprint is of what was sent: the same key with the cleaned text is another request.
  const other = await db!.call(user, "POST", "/conversations", { title: "제목" }, {}, options);
  assert.equal(other.status, 409, JSON.stringify(other.body));

  const post = await db!.call(user, "POST", "/posts", { category: "dev", title: "글\0", body: ODD });
  assert.equal(post.status, 201, JSON.stringify(post.body));
  assert.equal(post.data.title, "글");
  assert.equal(post.data.body, STORED);
});

test("a search with a zero character answers, also signed out", { skip: !URL_ && SKIP }, async () => {
  const user = await db!.person("FREE");
  for (const path of ["/postings?q=a%00b", "/posts?q=a%00b"]) {
    const found = await db!.call(user, "GET", path);
    assert.equal(found.status, 200, path + " " + JSON.stringify(found.body));
  }
  const guest = await handle(new Request("https://core.example/api/v1/postings?q=a%00b"),
    { APP_ENV: "production", REAL_POSTINGS_ENABLED: "true" },
    { query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date() });
  assert.equal(guest.status, 200, await guest.clone().text());
});
