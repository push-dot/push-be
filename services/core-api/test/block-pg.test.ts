import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, test } from "node:test";
import { promisify } from "node:util";

import type { CoreEnv } from "../src/handler.ts";
import type { JsonObject } from "../src/json.ts";
import { sendNotification } from "../src/push/notify.ts";
import { notify } from "../src/routes/recruiting-shared.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { ctxFor, parseJson } from "../test-support/recorder.ts";

const exec = promisify(execFile);
const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Someone = Person & { name: string };
type Listed = { id: string; userId: string; body: string; deleted: boolean; commentCount: number; blocked: boolean; author: { id: string } };
type Body = { data: Listed & Array<Listed>; page: { nextCursor: string | null; total: number }; error: { code: string; message: string } };

const ask = async (user: Person, method: string, path: string, body?: unknown) => {
  const res = await db!.call(user, method, path, body);
  return { status: res.status, ...parseJson<Body>(JSON.stringify(res.body ?? {})) };
};

const someone = async (): Promise<Someone> => {
  const user = await db!.person("FREE");
  const name = `n${crypto.randomUUID().slice(0, 12)}`;
  assert.equal((await ask(user, "PATCH", "/me/profile", { displayName: name, headline: "h" })).status, 200);
  return { ...user, name };
};

const post = async (user: Person, word: string): Promise<string> => {
  const res = await ask(user, "POST", "/posts", { category: "dev", title: word, body: word });
  assert.equal(res.status, 201);
  return res.data.id;
};

const comment = async (user: Person, postId: string, body: string, parentId?: string): Promise<string> => {
  const res = await ask(user, "POST", `/posts/${postId}/comments`, { body, parentId });
  assert.equal(res.status, 201, body);
  return res.data.id;
};

const block = async (by: Person, other: Person) => assert.equal((await ask(by, "POST", "/me/blocks", { userId: other.id })).status, 204);
const unblock = async (by: Person, other: Person) => assert.equal((await ask(by, "DELETE", `/me/blocks/${other.id}`)).status, 204);
const word = () => `w${crypto.randomUUID().slice(0, 12)}`;
const ids = (rows: Array<Listed>) => rows.map((row) => row.id);
const count = async (sql: string, params: Array<unknown>): Promise<number> => Number((await db!.pg.query(sql, params)).rows[0]?.n ?? 0);
const followsBetween = (a: Person, b: Person) => count("SELECT count(*)::int AS n FROM follows WHERE (follower_id = $1 AND followee_id = $2) OR (follower_id = $2 AND followee_id = $1)", [a.id, b.id]);

/** What `reader` gets of `author`: every place a post or a profile shows. */
const seen = async (reader: Person, author: Someone, postId: string, tag: string) => {
  const list = await ask(reader, "GET", `/posts?q=${tag}`);
  const popular = await ask(reader, "GET", `/posts?q=${tag}&sort=popular`);
  const found = await ask(reader, "GET", `/search?type=posts&q=${tag}`);
  const people = await ask(reader, "GET", `/search?type=people&q=${author.name}`);
  const profiles = await ask(reader, "GET", `/profiles?q=${author.name}`);
  const saved = await ask(reader, "GET", "/me/saved-posts");
  const commented = await ask(reader, "GET", "/me/commented-posts");
  return {
    list: ids(list.data).includes(postId), popular: ids(popular.data).includes(postId),
    search: ids(found.data).includes(postId), searchTotal: found.page.total,
    people: people.data.length, peopleTotal: people.page.total, profiles: profiles.data.length,
    saved: ids(saved.data).includes(postId), commented: ids(commented.data).includes(postId),
    post: (await ask(reader, "GET", `/posts/${postId}`)).status,
    comments: (await ask(reader, "GET", `/posts/${postId}/comments`)).status,
  };
};
const ALL = { list: true, popular: true, search: true, searchTotal: 1, people: 1, peopleTotal: 1, profiles: 1, saved: true, commented: true, post: 200, comments: 200 };
const NOTHING = { list: false, popular: false, search: false, searchTotal: 0, people: 0, peopleTotal: 0, profiles: 0, saved: false, commented: false, post: 404, comments: 404 };

test("neither side reads the other's posts and profile; unblocking brings them back, not the follow", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [b, x, third] = [await someone(), await someone(), await someone()];
  const [tagB, tagX] = [word(), word()];
  const [postB, postX] = [await post(b, tagB), await post(x, tagX)];
  for (const [reader, author, postId] of [[b, x, postX], [x, b, postB]] as const) {
    assert.equal((await ask(reader, "POST", `/posts/${postId}/save`)).status, 204);
    await comment(reader, postId, "hi");
    assert.equal((await ask(reader, "POST", `/users/${author.id}/follow`)).status, 204);
  }
  const before = await seen(third, x, postX, tagX);
  assert.equal((await ask(x, "PATCH", "/me/profile", { intro: "about me", skills: ["go"], jobCategory: "dev", tenureYears: 3, openToOffers: true })).status, 200);
  const whole = parseJson<JsonObject>(JSON.stringify((await ask(b, "GET", `/profiles/${x.id}`)).data));
  await block(b, x);
  await block(b, x);
  assert.equal(await followsBetween(b, x), 0);
  assert.deepEqual(await seen(b, x, postX, tagX), NOTHING);
  assert.deepEqual(await seen(x, b, postB, tagB), NOTHING);
  assert.deepEqual(await seen(third, x, postX, tagX), before);

  const unknown = crypto.randomUUID();
  for (const [method, path, same] of [
    ["GET", `/posts/${postB}`, `/posts/${unknown}`],
    ["GET", `/profiles/${b.id}`, `/profiles/${unknown}`],
    ["POST", `/posts/${postB}/comments`, `/posts/${unknown}/comments`],
    ["POST", `/posts/${postB}/save`, `/posts/${unknown}/save`],
    ["POST", `/users/${b.id}/follow`, `/users/${unknown}/follow`],
    ["DELETE", `/users/${b.id}/follow`, `/users/${unknown}/follow`],
  ] as const) {
    const [blockedAnswer, unknownAnswer] = [await ask(x, method, path, method === "POST" ? { body: "x" } : undefined), await ask(x, method, same, method === "POST" ? { body: "x" } : undefined)];
    assert.deepEqual([blockedAnswer.status, blockedAnswer.error.code, blockedAnswer.error.message], [404, unknownAnswer.error.code, unknownAnswer.error.message], `${method} ${path}`);
  }
  assert.equal((await ask(b, "POST", `/users/${x.id}/follow`)).status, 404);

  const blockedProfile = await ask(b, "GET", `/profiles/${x.id}`);
  assert.equal(blockedProfile.status, 200);
  assert.deepEqual(blockedProfile.data, {
    userId: x.id, displayName: x.name, avatarUrl: whole.avatarUrl, headline: "", jobCategory: null, tenureYears: null,
    careerStatus: null, openToOffers: false, intro: "", careers: [], skills: [], followerCount: 0, followingCount: 0,
    postCount: 0, resumeSourceId: null, contact: null, verifiedCompany: null, updatedAt: "1970-01-01T00:00:00Z",
    following: false, offered: false, blocked: true,
  });
  assert.equal((await ask(third, "GET", `/profiles/${x.id}`)).data.blocked, false);
  await block(x, b);
  assert.equal((await ask(b, "GET", `/profiles/${x.id}`)).status, 404, "both blocked");
  assert.equal((await ask(b, "GET", "/me/blocks")).data.length, 1);
  await unblock(x, b);
  await unblock(b, x);
  // Everything is back; only the follow the block removed stays gone.
  assert.deepEqual((await ask(b, "GET", `/profiles/${x.id}`)).data, { ...whole, following: false, followerCount: 0, followingCount: 0 });
  assert.deepEqual(await seen(b, x, postX, tagX), ALL);
  assert.deepEqual(await seen(x, b, postB, tagB), ALL);
  assert.equal(await followsBetween(b, x), 0);
});

test("comments behind a block are left out, or stay empty above what is still readable", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [b, x, third] = [await someone(), await someone(), await someone()];
  const tag = word();
  const thread = await post(third, tag);
  const alone = await comment(x, thread, "x alone");
  const held = await comment(x, thread, "x with replies");
  const middle = await comment(x, thread, "x reply", held);
  const deep = await comment(third, thread, "third below", middle);
  const mine = await comment(b, thread, "b alone");
  await block(b, x);
  for (const [reader, hidden, kept] of [[b, [held, middle], [deep, mine]], [x, [], [alone, held, middle, deep]]] as const) {
    const rows = (await ask(reader, "GET", `/posts/${thread}/comments`)).data;
    const places = rows.filter((row) => row.deleted);
    assert.deepEqual(ids(places).sort(), [...hidden].sort());
    for (const place of places) {assert.deepEqual([place.author.id, place.body], ["", "삭제된 댓글이에요"]);}
    assert.deepEqual(ids(rows.filter((row) => !row.deleted)).sort(), [...kept].sort());
    const readable = rows.filter((row) => !row.deleted).length;
    assert.equal((await ask(reader, "GET", `/posts/${thread}`)).data.commentCount, readable);
    assert.equal((await ask(reader, "GET", `/posts?q=${tag}`)).data[0].commentCount, readable);
  }
  assert.equal((await ask(third, "GET", `/posts/${thread}/comments`)).data.length, 5);
  assert.equal((await ask(third, "GET", `/posts/${thread}`)).data.commentCount, 5);
  assert.equal((await ask(x, "POST", `/posts/${thread}/comments`, { body: "to b", parentId: mine })).status, 404);
  assert.equal((await ask(b, "POST", `/posts/${thread}/comments`, { body: "to x", parentId: alone })).status, 404);
  await unblock(b, x);
  assert.equal((await ask(b, "GET", `/posts/${thread}/comments`)).data.filter((row) => !row.deleted).length, 5);
});

test("paging past left-out posts gives full pages and no row twice", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [b, x, third] = [await someone(), await someone(), await someone()];
  const tag = word();
  const kept: Array<string> = [];
  for (let i = 0; i < 7; i += 1) {
    kept.push(await post(third, tag));
    await post(x, tag);
  }
  await block(b, x);
  const got: Array<string> = [];
  const sizes: Array<number> = [];
  let cursor = "";
  do {
    const page = await ask(b, "GET", `/posts?q=${tag}&limit=3${cursor}`);
    sizes.push(page.data.length);
    got.push(...ids(page.data));
    cursor = page.page.nextCursor ? `&cursor=${page.page.nextCursor}` : "";
  } while (cursor);
  assert.deepEqual(sizes, [3, 3, 1]);
  assert.deepEqual(got, [...kept].reverse());
});

test("blocks at one moment are each kept once, and a follow at that moment does not survive", async (t) => {
  if (!db) {return t.skip(SKIP);}
  for (let round = 0; round < 8; round += 1) {
    const [b, x] = [await someone(), await someone()];
    const [, followed] = await Promise.all([block(b, x), ask(x, "POST", `/users/${b.id}/follow`), ask(b, "POST", `/users/${x.id}/follow`), block(x, b), block(b, x)]);
    assert.ok(followed.status === 204 || followed.status === 404);
    assert.equal(await followsBetween(b, x), 0);
    assert.equal(await count("SELECT count(*)::int AS n FROM user_blocks WHERE blocker_id = ANY($1::uuid[])", [[b.id, x.id]]), 2);
  }
});

const ctxOf = (actor: Person, env: CoreEnv) => ({ ...ctxFor({ query: db!.pg.query, transaction: db!.pg.transaction }, env, new Date()), user: { ...ctxFor({ query: db!.pg.query }, env, new Date()).user, id: actor.id } });
const notesOf = (user: Person) => count("SELECT count(*)::int AS n FROM notifications WHERE user_id = $1", [user.id]);

const deliver = async (payload: unknown): Promise<void> => {
  const script = `
import asyncio, json, os
import asyncpg
from app.workers.handlers.notify import make_notify

async def main():
    conn = await asyncpg.connect(os.environ["BILLING_PG_URL"])
    for kind in ("json", "jsonb"):
        await conn.set_type_codec(kind, encoder=json.dumps, decoder=json.loads, schema="pg_catalog")
    payload = json.loads(os.environ["PAYLOAD"])
    async def push(messages, refused):
        return 0
    await make_notify(lambda: conn, push)(type("C", (), {"job": {"payload": payload}})())
    await conn.close()

asyncio.run(main())
`;
  await exec("uv", ["run", "--no-sync", "python", "-c", script], {
    cwd: new URL("../../ai", import.meta.url).pathname,
    env: { ...process.env, BILLING_PG_URL: URL_, PAYLOAD: JSON.stringify(payload), DB_DRIVER: "asyncpg" },
  });
};

const queuedPayload = async (user: Person): Promise<JsonObject> => {
  const row = (await db!.pg.query("SELECT payload FROM ai_jobs WHERE user_id = $1 AND type = 'notify' ORDER BY created_at DESC LIMIT 1", [user.id])).rows[0];
  return parseJson<JsonObject>(JSON.stringify(row?.payload));
};

test("no new notification crosses a block, a queued one is not sent, application notices go on", async (t) => {
  if (!db) {return t.skip(SKIP);}
  for (const flip of [false, true]) {
    const [first, second] = [await someone(), await someone()];
    const [to, from] = flip ? [second, first] : [first, second];
    const notice = { userId: to.id, type: "COMMENT", title: "t", body: "b", target: { kind: "bot", id: "x" }, actorId: from.id };
    await sendNotification(ctxOf(from, { APP_ENV: "production", QUEUE_BACKEND: "redis", DISPATCH_ORIGIN: "" }), notice);
    const waiting = await queuedPayload(to);
    assert.equal(waiting.actorId, from.id);
    await block(first, second);
    await deliver(waiting);
    await sendNotification(ctxOf(from, { APP_ENV: "production" }), notice);
    await notify(ctxOf(from, { APP_ENV: "production" }), to.id, "OFFER", "t", "b", { kind: "bot", id: "x" });
    assert.equal(await notesOf(to), 0);
    await notify(ctxOf(from, { APP_ENV: "production" }), to.id, "APPLICATION_STAGE", "t", "b", { kind: "activity", id: "a" });
    assert.equal(await notesOf(to), 1, "an application notice passes");
    await unblock(first, second);
    await deliver(waiting);
    assert.equal(await notesOf(to), 2);
  }
});

const listed = async (user: Person) => [(await ask(user, "GET", "/me/notifications")).data.length, Number(parseJson<{ data: { count: number } }>(JSON.stringify(await ask(user, "GET", "/me/notifications/unread"))).data.count)];

test("old comment notices behind a block are not listed or counted, and come back after unblocking", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [b, x, third] = [await someone(), await someone(), await someone()];
  const [ownB, ownThird] = [await post(b, word()), await post(third, word())];
  await comment(x, ownB, "on your post");
  const mine = await comment(b, ownThird, "mine");
  await comment(x, ownThird, "reply to you", mine);
  const theirs = await comment(x, ownThird, "x comment");
  await comment(b, ownThird, "reply to x", theirs);
  await comment(third, ownB, "from third");
  assert.deepEqual([await listed(b), await listed(x)], [[3, 3], [1, 1]]);
  await block(b, x);
  assert.deepEqual([await listed(b), await listed(x)], [[1, 1], [0, 0]]);
  await unblock(b, x);
  assert.deepEqual([await listed(b), await listed(x)], [[3, 3], [1, 1]]);
});

test("offers between two are gone for both while either blocks, with their notices, and come back", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [sender, owner] = [await db.employer("모아", `a${word()}@moa.example`), await someone()];
  assert.equal((await ask(owner, "PATCH", "/me/profile", { openToOffers: true })).status, 200);
  const sent = await ask(sender, "POST", `/profiles/${owner.id}/offer`, { message: "join" });
  assert.equal(sent.status, 201);
  const offer = `/me/offers/${sent.data.id}`;
  assert.equal((await ask(owner, "POST", `${offer}/accept`, {})).status, 200);
  const boxes = [[owner, "received"], [sender, "sent"]] as const;
  const shown = async () => Promise.all(boxes.map(async ([user, box]) => {
    const list = await ask(user, "GET", `/me/offers?box=${box}`);
    return [list.data.length, list.page.total, (await ask(user, "GET", offer)).status, ...(await listed(user))];
  }));
  const before = await shown();
  assert.deepEqual(before, [[1, 1, 200, 1, 1], [1, 1, 200, 1, 1]]);
  for (const [by, other] of [[owner, sender], [sender, owner]] as const) {
    await block(by, other);
    assert.deepEqual(await shown(), [[0, 0, 404, 0, 0], [0, 0, 404, 0, 0]]);
    const offered = await ask(sender, "POST", `/profiles/${owner.id}/offer`, { message: "again" });
    const unknown = await ask(sender, "POST", `/profiles/${crypto.randomUUID()}/offer`, { message: "again" });
    assert.deepEqual([offered.status, offered.error.code, offered.error.message], [404, unknown.error.code, unknown.error.message]);
    for (const user of [sender, owner]) {
      for (const tail of ["/messages", "/accept", "/decline", "/archive"]) {
        assert.equal((await ask(user, "POST", offer + tail, { body: "hi" })).status, 404, tail);
      }
      assert.equal((await ask(user, "GET", `${offer}/messages`)).status, 404);
    }
    assert.equal((await ask(other, "POST", `${offer}/report`, {})).status, 404);
    assert.equal((await ask(by, "POST", `${offer}/report`, {})).status, 204);
    await unblock(by, other);
    assert.deepEqual(await shown(), before);
    assert.equal((await ask(sender, "POST", `${offer}/messages`, { body: "hi" })).status, 201);
    await db.pg.query("DELETE FROM notifications WHERE type = 'OFFER' AND title = '새 메시지' AND user_id = ANY($1::uuid[])", [[owner.id, sender.id]]);
  }
});
