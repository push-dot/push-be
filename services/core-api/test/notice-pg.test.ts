import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import { parseJson } from "../test-support/recorder.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const broadcast = async (
  key: string, effectiveOn: string, userIds: Array<string> | null,
  createdAt = "now()", publishAt = "now() - interval '1 second'", withdrawnAt = "NULL",
) => {
  await db!.pg.query(
    `INSERT INTO notice_broadcasts (key, title, body, target, effective_on, user_ids, created_at, publish_at, withdrawn_at)
     VALUES ($1, 'title ' || $1, 'body', jsonb_build_object('kind', 'notice', 'id', $1::text, 'url', 'https://push.example/terms'), $2::date, $3::uuid[], ${createdAt}, ${publishAt}, ${withdrawnAt})`,
    [key, effectiveOn, userIds]);
};

test("a NOTICE is listed and counted under both sources", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  await db.pg.query(
    "INSERT INTO notifications (id, user_id, type, title, body, target, source) VALUES (gen_random_uuid(), $1::uuid, 'NOTICE', 'notice', '', '{}', 'push'), (gen_random_uuid(), $1::uuid, 'AI_DONE', 'bot', '', '{}', 'bot')",
    [user.id]);
  const titles = async (source: string) => {
    const { data } = (await db!.call(user, "GET", `/me/notifications?source=${source}`)).body;
    return parseJson<Array<{ title: string }>>(JSON.stringify(data)).map((n) => n.title).sort();
  };
  assert.deepEqual(await titles("bot"), ["bot", "notice"]);
  assert.deepEqual(await titles("push"), ["notice"]);
  assert.equal((await db.call(user, "GET", "/me/notifications/unread?source=bot")).data.count, 2);
  assert.equal((await db.call(user, "GET", "/me/notifications/unread?source=push")).data.count, 1);
});

test("the banner notice is the newest one sent to me that is not yet in effect", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  const other = await db.person("FREE");
  const notice = async (who = user) => parseJson<{ key: string } | null>(JSON.stringify((await db!.call(who, "GET", "/me/notice")).body.data));
  await db.pg.query("DELETE FROM notice_broadcasts");
  t.after(async () => { await db!.pg.query("DELETE FROM notice_broadcasts"); });
  assert.equal(await notice(), null);

  await broadcast("past", "2000-01-01", null);
  assert.equal(await notice(), null);

  await broadcast("terms-1.1", "2999-01-05", null, "now() - interval '1 minute'");
  assert.deepEqual(await notice(), { key: "terms-1.1", title: "title terms-1.1", body: "body", url: "https://push.example/terms", effectiveOn: "2999-01-05" });

  await broadcast("terms-test", "2999-02-01", [other.id]);
  assert.equal((await notice())?.key, "terms-1.1");
  assert.equal((await notice(other))?.key, "terms-test");
});

test("a scheduled banner appears at publish_at only for its audience and hides when withdrawn", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  const other = await db.person("FREE");
  const notice = async (who = user) => parseJson<{ key: string } | null>(JSON.stringify((await db!.call(who, "GET", "/me/notice")).body.data));
  await db.pg.query("DELETE FROM notice_broadcasts");
  t.after(async () => { await db!.pg.query("DELETE FROM notice_broadcasts"); });

  await broadcast("scheduled", "2999-01-05", null, "now()", "now() + interval '1 hour'");
  assert.equal(await notice(), null);

  await db.pg.query("UPDATE notice_broadcasts SET publish_at = now() - interval '1 second' WHERE key = 'scheduled'");
  assert.deepEqual(await notice(), {
    key: "scheduled", title: "title scheduled", body: "body",
    url: "https://push.example/terms", effectiveOn: "2999-01-05",
  });

  await broadcast("scheduled-other", "2999-01-05", [other.id], "now() + interval '1 minute'", "now() - interval '1 second'");
  assert.equal((await notice())?.key, "scheduled");
  assert.equal((await notice(other))?.key, "scheduled-other");

  await db.pg.query("UPDATE notice_broadcasts SET withdrawn_at = now() WHERE key = 'scheduled'");
  assert.equal(await notice(), null);
  assert.equal((await notice(other))?.key, "scheduled-other");
});

type EnglishBanner = { title: string; body: string; url?: string };

test("an English reader sees the English banner and a Korean reader sees the Korean one", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  const sent = `en-${randomUUID().slice(0, 8)}`;
  const scheduledKey = `en-${randomUUID().slice(0, 8)}`;
  const plain = `ko-${randomUUID().slice(0, 8)}`;
  const fallback = `en-${randomUUID().slice(0, 8)}`;
  t.after(async () => {
    await db!.pg.query("DELETE FROM notice_broadcasts WHERE key = ANY($1::text[])", [[sent, scheduledKey, plain, fallback]]);
  });
  const read = async (language: string) => parseJson<{
    key: string; title: string; body: string; url: string; effectiveOn: string;
  } | null>(JSON.stringify((await db!.call(user, "GET", "/me/notice", undefined, {}, {
    headers: { "accept-language": language },
  })).body.data));
  const insert = async (key: string, title: string, body: string, url: string, en: EnglishBanner | null, publishAt: string) => {
    await db!.pg.query(
      `INSERT INTO notice_broadcasts (key, title, body, target, effective_on, publish_at, payload, created_at)
       VALUES ($1, $2, $3, jsonb_build_object('kind', 'notice', 'id', $1::text, 'url', $4::text), '2027-01-20'::date, ${publishAt}, $5::jsonb, '9999-01-01')`,
      [key, title, body, url, JSON.stringify(en === null ? {} : { en })]);
  };
  await insert(sent, "약관이 바뀌어요", "2027년 1월 20일부터 적용돼요", "https://push.example/ko", {
    title: "Terms on {effectiveOn}", body: "From {effectiveOn}.", url: "https://push.example/en",
  }, "now() - interval '1 second'");
  assert.deepEqual(await read("ko"), {
    key: sent, title: "약관이 바뀌어요", body: "2027년 1월 20일부터 적용돼요",
    url: "https://push.example/ko", effectiveOn: "2027-01-20",
  });
  assert.deepEqual(await read("en"), {
    key: sent, title: "Terms on January 20, 2027", body: "From January 20, 2027.",
    url: "https://push.example/en", effectiveOn: "2027-01-20",
  });

  await insert(scheduledKey, "예약 제목", "예약 본문", "https://push.example/ko", {
    title: "Scheduled {effectiveOn}", body: "Opens {effectiveOn}.", url: "https://push.example/en",
  }, "now() + interval '1 hour'");
  await db.pg.query("UPDATE notice_broadcasts SET publish_at = now() + interval '1 hour' WHERE key = $1", [sent]);
  assert.equal(await read("ko"), null);
  assert.equal(await read("en"), null);
  await db.pg.query("UPDATE notice_broadcasts SET publish_at = now() - interval '1 second' WHERE key = $1", [scheduledKey]);
  assert.deepEqual(await read("ko"), {
    key: scheduledKey, title: "예약 제목", body: "예약 본문",
    url: "https://push.example/ko", effectiveOn: "2027-01-20",
  });
  assert.deepEqual(await read("en"), {
    key: scheduledKey, title: "Scheduled January 20, 2027", body: "Opens January 20, 2027.",
    url: "https://push.example/en", effectiveOn: "2027-01-20",
  });

  await db.pg.query("DELETE FROM notice_broadcasts WHERE key = $1", [scheduledKey]);
  await insert(plain, "한국어만", "본문", "https://push.example/ko", null, "now() - interval '1 second'");
  assert.deepEqual(await read("en"), {
    key: plain, title: "한국어만", body: "본문", url: "https://push.example/ko", effectiveOn: "2027-01-20",
  });

  await db.pg.query("DELETE FROM notice_broadcasts WHERE key = $1", [plain]);
  await insert(fallback, "행 제목", "행 본문", "https://push.example/ko", {
    title: "Fallback title", body: "Fallback body",
  }, "now() - interval '1 second'");
  assert.equal((await read("en"))?.url, "https://push.example/ko");
  assert.equal((await read("en"))?.title, "Fallback title");
});
