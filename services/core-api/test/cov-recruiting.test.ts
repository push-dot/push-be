import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { postJson, recorder } from "../test-support/recorder.ts";

import type { Query } from "../src/db.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";

const ME = "12345678-1234-4678-8234-567812345678";
const OTHER = "bbbbbbbb-0000-4000-8000-000000000002";
const OFFER = "eeeeeeee-0000-4000-8000-000000000005";
const POSTING = "dddddddd-0000-4000-8000-000000000004";
const LINK = "aaaaaaaa-0000-4000-8000-000000000001";
const NOW = new Date("2026-10-22T00:00:00Z");
const env: CoreEnv = { APP_ENV: "production" };

type Row = Awaited<ReturnType<Query>>["rows"][number];
type Call = { sql: string; params: Array<unknown> };
type Body<D = Row & Array<Row>> = { data: D; page?: { nextCursor: string | null; hasMore: boolean; total?: number }; error?: { code: string; message: string; details: unknown } };

const rows = (r: Array<Row>) => ({ rows: r, rowCount: r.length });

function world(reply: (sql: string, params: Array<unknown>) => Array<Row> | Error | undefined = () => undefined) {
  const seen: Array<Call> = [];
  const query: Query = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("rate_limits")) {return rows([{ hits: 1 }]);}
    if (sql.includes("access_tokens")) {
      return rows([{ id: ME, display_name: "Ada", locale: "ko", plan: "FREE", created_at: "2026-01-01T00:00:00Z", token_expires_at: "2099-01-01T00:00:00Z" }]);
    }
    if (sql.startsWith("INSERT INTO idempotency_keys")) {return rows([{ id: "idem" }]);}
    const r = reply(sql, params);
    if (r instanceof Error) {throw r;}
    return rows(r ?? []);
  };
  const call = async <D = Row & Array<Row>>(method: string, path: string, body?: unknown) => {
    const res = await handle(new Request(`https://core.example${path}`, {
      method,
      headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }), env, { query, now: () => NOW });
    const text = await res.text();
    const parsed: Body<D> = text ? JSON.parse(text) : null;
    return { status: res.status, body: parsed };
  };
  return { seen, call };
}

beforeEach(() => resetLimits());

// --- links ---------------------------------------------------------------

test("links: list is scoped to the caller, filters by kind and paginates", async () => {
  const rows = [1, 2].map((i) => ({ id: `0000000${i}-0000-4000-8000-000000000000`, kind: "github", url: "https://github.com/a", title: null,
    status: null, fit_count: null, ai_read: "t", created_at: `2026-10-0${3 - i}T00:00:00Z` }));
  const w = world((sql, params) => sql.includes("FROM user_links") ? rows.slice(0, Number(params.at(-1))) : undefined);
  const res = await w.call("GET", "/api/v1/me/links?kind=github&limit=1");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, [{ id: rows[0].id, kind: "github", url: "https://github.com/a", title: "", status: "READ", fitCount: 0, aiRead: true, createdAt: "2026-10-02T00:00:00Z" }]);
  assert.equal(res.body.page?.hasMore, true);
  assert.match(w.seen.at(-1)!.sql, /WHERE user_id = \$1 AND deleted_at IS NULL AND kind = \$2 ORDER BY created_at DESC, id DESC LIMIT \$3$/);
  assert.deepEqual(w.seen.at(-1)!.params, [ME, "github", 2]);

  await w.call("GET", `/api/v1/me/links?cursor=${res.body.page.nextCursor}`);
  assert.match(w.seen.at(-1)!.sql, /WHERE user_id = \$1 AND deleted_at IS NULL AND \(created_at, id\) < \(\$2, \$3\)/);

  const bad = await w.call("GET", "/api/v1/me/links?kind=video");
  assert.equal(bad.status, 422);
  assert.deepEqual(bad.body.error?.details, { field: "kind" });
});

test("links: create infers the kind from the host", async () => {
  for (const [url, kind] of [
    ["https://github.com/ada", "github"], ["https://gist.github.com/ada", "github"], ["https://ada.velog.io/x", "blog"],
    ["https://ada.notion.site/cv", "portfolio"], ["http://example.com", "other"],
  ]) {
    resetLimits();
    const w = world();
    const res = await w.call("POST", "/api/v1/me/links", { url, title: "mine", aiRead: true });
    assert.equal(res.status, 201, url);
    assert.equal(res.body.data.kind, kind, url);
    assert.equal(res.body.data.aiRead, true);
    const insert = w.seen.find((c) => c.sql.startsWith("INSERT INTO user_links"))!;
    assert.deepEqual(insert.params.slice(1, 4), [ME, kind, url]);
  }
});

test("links: create returns the live link with the same address instead of a second row", async () => {
  const stored = new Map<string, Row>();
  const w = world((sql, params) => {
    if (sql.startsWith("SELECT id, kind, url, title, status, fit_count, ai_read, created_at FROM user_links")) {
      return [...stored.values()].filter((row) => row.user_id === params[0] && !row.deleted_at);
    }
    if (sql.startsWith("INSERT INTO user_links")) {
      const id = String(params[0]);
      stored.set(id, {
        id, user_id: String(params[1]), kind: String(params[2]), url: String(params[3]),
        title: String(params[4]), status: String(params[5]), fit_count: 0,
        ai_read: params[6] === true, created_at: String(params[7]), deleted_at: null,
      });
      return [];
    }
    if (sql.startsWith("UPDATE user_links SET deleted_at = $3")) {
      const row = stored.get(String(params[0]));
      if (!row || row.user_id !== params[1] || row.deleted_at) {return [];}
      row.deleted_at = String(params[2]);
      return [{ id: row.id }];
    }
    return undefined;
  });

  const first = await w.call("POST", "/api/v1/me/links", { url: "https://example.com/a" });
  assert.equal(first.status, 201);
  const again = await w.call("POST", "/api/v1/me/links", { url: "https://Example.com/a/" });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.id, first.body.data.id);
  assert.equal(stored.size, 1);

  assert.equal((await w.call("DELETE", `/api/v1/me/links/${first.body.data.id}`)).status, 204);
  const afterDelete = await w.call("POST", "/api/v1/me/links", { url: "https://example.com/a" });
  assert.equal(afterDelete.status, 201);
  assert.notEqual(afterDelete.body.data.id, first.body.data.id);
  assert.equal(stored.size, 2);
});

test("links: create validates url, kind, managed fields and aiRead", async () => {
  const cases: Array<[unknown, number, unknown]> = [
    [{ url: "ftp://x.example" }, 400, { field: "url" }],
    [{ url: "https://u:p@x.example" }, 400, { field: "url" }],
    [{ url: "" }, 400, { field: "url" }],
    [{ url: "https://x.example", kind: "video" }, 422, { field: "kind" }],
    [{ url: "https://x.example", status: "READ" }, 400, { field: "status" }],
    [{ url: "https://x.example", aiRead: "yes" }, 400, { field: "aiRead" }],
  ];
  for (const [body, status, details] of cases) {
    resetLimits();
    const w = world();
    const res = await w.call("POST", "/api/v1/me/links", body);
    assert.equal(res.status, status, JSON.stringify(body));
    assert.deepEqual(res.body.error?.details, details);
    assert.equal(w.seen.some((c) => c.sql.startsWith("INSERT INTO user_links")), false);
  }
});

test("links: patch and delete only touch the caller's link", async () => {
  const w = world((sql, params) => {
    if (sql.startsWith("UPDATE user_links")) {
      return params[1] === ME && params[0] === LINK ? [{ id: LINK, kind: "blog", url: "https://b.example", title: "t", status: "READ", fit_count: 2, ai_read: false, created_at: "2026-10-01T00:00:00Z" }] : [];
    }
    return undefined;
  });
  const patched = await w.call("PATCH", `/api/v1/me/links/${LINK}`, { kind: "blog", title: "t", url: "https://b.example", aiRead: false });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.data.fitCount, 2);
  assert.match(w.seen.at(-1)!.sql, /WHERE id = \$1 AND user_id = \$2 AND deleted_at IS NULL RETURNING/);
  assert.deepEqual(w.seen.at(-1)!.params, [LINK, ME, "t", "blog", "https://b.example", false]);

  const missing = await w.call("PATCH", `/api/v1/me/links/${OTHER}`, { title: "x" });
  assert.equal(missing.status, 404);
  assert.deepEqual(w.seen.at(-1)!.params, [OTHER, ME, "x", null, null, null]);

  for (const body of [{ url: "javascript:alert(1)" }, { kind: "nope" }, { fitCount: 3 }]) {
    const bad = await w.call("PATCH", `/api/v1/me/links/${LINK}`, body);
    assert.ok(bad.status === 400 || bad.status === 422, JSON.stringify(body));
  }

  const removed = await w.call("DELETE", `/api/v1/me/links/${LINK}`);
  assert.equal(removed.status, 204);
  assert.match(w.seen.at(-1)!.sql, /^UPDATE user_links SET deleted_at = \$3 WHERE id = \$1 AND user_id = \$2 AND deleted_at IS NULL/);
  assert.deepEqual(w.seen.at(-1)!.params, [LINK, ME, NOW.toISOString()]);
  assert.equal(w.seen.some((c) => c.sql.startsWith("DELETE FROM user_links")), false);
  const notMine = await w.call("DELETE", `/api/v1/me/links/${OTHER}`);
  assert.equal(notMine.status, 404);
});

test("links: restore undoes a delete, repeats safely and stays scoped to the caller", async () => {
  const links = new Map<string, { owner: string; deletedAt: unknown }>([[LINK, { owner: ME, deletedAt: null }]]);
  const w = world((sql, params) => {
    const link = links.get(String(params[0]));
    const mine = (link !== null && link !== undefined) && link.owner === params[1];
    if (sql.startsWith("UPDATE user_links SET deleted_at = $3")) {
      if (!mine || (link.deletedAt !== null && link.deletedAt !== undefined)) {return [];}
      link.deletedAt = params[2];
      return [{ id: LINK }];
    }
    if (sql.startsWith("UPDATE user_links SET deleted_at = NULL")) {
      if (!mine) {return [];}
      link.deletedAt = null;
      return [{ id: LINK, kind: "blog", url: "https://b.example", title: "t", status: "READ", fit_count: 1, ai_read: true, created_at: "2026-10-01T00:00:00Z" }];
    }
    if (sql.startsWith("UPDATE user_links SET title")) {return mine && (link.deletedAt === null || link.deletedAt === undefined) ? [{ id: LINK }] : [];}
    return undefined;
  });
  assert.equal((await w.call("DELETE", `/api/v1/me/links/${LINK}`)).status, 204);
  assert.equal((await w.call("DELETE", `/api/v1/me/links/${LINK}`)).status, 404);
  assert.equal((await w.call("PATCH", `/api/v1/me/links/${LINK}`, { title: "x" })).status, 404);

  const restored = await w.call("POST", `/api/v1/me/links/${LINK}/restore`);
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.body.data, { id: LINK, kind: "blog", url: "https://b.example", title: "t", status: "READ", fitCount: 1, aiRead: true, createdAt: "2026-10-01T00:00:00Z" });
  assert.equal(links.get(LINK)!.deletedAt, null);
  assert.equal((await w.call("POST", `/api/v1/me/links/${LINK}/restore`)).status, 200);
  assert.equal((await w.call("PATCH", `/api/v1/me/links/${LINK}`, { title: "x" })).status, 200);

  links.set(OTHER, { owner: OTHER, deletedAt: "2026-10-01T00:00:00Z" });
  assert.equal((await w.call("POST", `/api/v1/me/links/${OTHER}/restore`)).status, 404);
  assert.equal(links.get(OTHER)!.deletedAt, "2026-10-01T00:00:00Z");
  assert.equal((await w.call("POST", "/api/v1/me/links/not-a-uuid/restore")).status, 400);
});

// --- devices & notifications --------------------------------------------

test("devices: register upserts the caller's push token and delete removes it", async () => {
  const w = world();
  const res = await w.call("POST", "/api/v1/me/devices", { token: "ExponentPushToken[abc]", platform: "ios" });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.data, { token: "ExponentPushToken[abc]", platform: "ios", app: "push" });
  assert.deepEqual(w.seen.find((c) => c.sql.includes("INSERT INTO user_devices"))?.params.slice(0, 3), [ME, "ExponentPushToken[abc]", "ios"]);

  const bot = await w.call("POST", "/api/v1/me/devices", { token: "ExponentPushToken[bot]", platform: "ios", app: "push-bot" });
  assert.equal(bot.status, 201);
  assert.equal(bot.body.data.app, "push-bot");
  assert.equal(w.seen.filter((c) => c.sql.includes("INSERT INTO user_devices")).at(-1)?.params[4], "push-bot");
  assert.equal((await w.call("POST", "/api/v1/me/devices", { token: "t", platform: "ios", app: "other" })).status, 422);

  const bad = await w.call("POST", "/api/v1/me/devices", { token: "t", platform: "web" });
  assert.equal(bad.status, 422);
  assert.deepEqual(bad.body.error?.details, { field: "platform" });

  const del = await w.call("DELETE", `/api/v1/me/devices/${encodeURIComponent("ExponentPushToken[abc]")}`);
  assert.equal(del.status, 204);
  assert.deepEqual(w.seen.at(-1)!.params, [ME, "ExponentPushToken[abc]"]);

  const unregister = await w.call("POST", "/api/v1/me/devices/unregister", { token: "ExponentPushToken[def]" });
  assert.equal(unregister.status, 204);
  assert.deepEqual(w.seen.filter((c) => c.sql.startsWith("DELETE FROM user_devices")).at(-1)?.params, [ME, "ExponentPushToken[def]"]);
  assert.equal((await w.call("POST", "/api/v1/me/devices/unregister", {})).status, 400);
});

test("notifications: unread count, list mapping and pagination", async () => {
  const w = world((sql, params) => {
    if (sql.startsWith("SELECT count(*)::int AS count FROM notifications")) {return [{ count: "4" }];}
    if (sql.includes("FROM notifications WHERE user_id = $1")) {
      return [
        { id: "f2000000-0000-4000-8000-000000000002", type: "OFFER", title: "새 제안", body: null, target: '{"kind":"offer","id":"o1"}', read_at: null, created_at: "2026-10-02T00:00:00Z" },
        { id: "f2000000-0000-4000-8000-000000000001", type: null, title: null, body: "b", target: "[1]", read_at: "2026-10-02T00:00:00Z", created_at: "2026-10-01T00:00:00Z" },
      ].slice(0, Number(params.at(-1)));
    }
    return undefined;
  });
  const unread = await w.call("GET", "/api/v1/me/notifications/unread");
  assert.deepEqual(unread.body.data, { count: 4 });
  assert.deepEqual(w.seen.at(-1)!.params, [ME, null]);
  await w.call("GET", "/api/v1/me/notifications/unread?source=bot");
  assert.deepEqual(w.seen.at(-1)!.params, [ME, "bot"]);
  assert.equal((await w.call("GET", "/api/v1/me/notifications?source=nope")).status, 400);
  await w.call("GET", "/api/v1/me/notifications?source=bot");
  assert.deepEqual(w.seen.at(-1)!.params, [ME, "bot", 51]);

  const list = await w.call("GET", "/api/v1/me/notifications?limit=1");
  assert.deepEqual(list.body.data, [{ id: "f2000000-0000-4000-8000-000000000002", type: "OFFER", title: "새 제안", body: "", source: "push", target: { kind: "offer", id: "o1" }, readAt: null, createdAt: "2026-10-02T00:00:00Z" }]);
  assert.equal(list.body.page?.hasMore, true);
  await w.call("GET", `/api/v1/me/notifications?cursor=${list.body.page.nextCursor}`);
  assert.match(w.seen.at(-1)!.sql, /AND \(created_at, id\) < \(\$3, \$4\)/);
  const rest = await w.call("GET", "/api/v1/me/notifications");
  assert.deepEqual(rest.body.data[1].target, {});
});

test("notifications: mark all, mark ids, and reject non-array ids", async () => {
  const w = world();
  assert.equal((await w.call("POST", "/api/v1/me/notifications/read", { all: true })).status, 204);
  assert.match(w.seen.find((c) => c.sql.startsWith("UPDATE notifications"))!.sql, /WHERE user_id = \$1 AND read_at IS NULL$/);

  const ids = [LINK, OTHER];
  assert.equal((await w.call("POST", "/api/v1/me/notifications/read", { ids })).status, 204);
  assert.deepEqual(w.seen.filter((c) => c.sql.startsWith("UPDATE notifications")).at(-1)!.params.slice(0, 2), [ME, ids.join("\u001f")]);

  const before = w.seen.length;
  assert.equal((await w.call("POST", "/api/v1/me/notifications/read", { ids: [] })).status, 204);
  assert.equal(w.seen.slice(before).some((c) => c.sql.startsWith("UPDATE notifications")), false);

  const bad = await w.call("POST", "/api/v1/me/notifications/read", { ids: "all" });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.error?.details, { field: "ids" });
  const badId = await w.call("POST", "/api/v1/me/notifications/read", { ids: ["nope"] });
  assert.equal(badId.status, 400);
  assert.deepEqual(badId.body.error?.details, { field: "ids" });
});

// --- offers --------------------------------------------------------------

const offerRow = (extra: Row = {}) => ({
  id: OFFER, sender_id: ME, sender_name: "Ada", profile_user_id: OTHER, recipient_name: "Bob", message: "join us",
  posting_id: POSTING, posting_title: "Backend", posting_company: "Acme", posting_image: "logo.png",
  posting_location: "서울 강남구", posting_career_min: 5, posting_career_max: null, posting_deadline: "2026-11-20T00:00:00.000Z",
  status: "SENT", read_at: null,
  created_at: "2026-10-22T00:00:00Z", sender_headline: null, sender_avatar: "me.png", sender_company: "", ...extra,
});

const offerWorld = (opts: { posting?: boolean; profile?: Row | null; insert?: Error; pref?: boolean; verified?: boolean; locale?: string } = {}) => world((sql) => {
  if (opts.locale && sql.includes("SELECT locale FROM users")) {return [{ locale: opts.locale }];}
  if (sql.includes("FROM personal_company_verifications")) {return opts.verified === false ? [] : [{ verified: 1 }];}
  if (sql.startsWith("SELECT p.id FROM job_postings p JOIN company_members")) {return opts.posting === false ? [] : [{ id: POSTING }];}
  if (sql.includes("FROM profiles p LEFT JOIN user_settings")) {return opts.profile === null ? [] : [opts.profile ?? { user_id: OTHER, open_to_offers: true, profile_public: true }];}
  if (sql.startsWith("INSERT INTO offers")) {return opts.insert;}
  if (sql.includes("AS enabled FROM user_settings")) {return opts.pref === undefined ? [] : [{ enabled: opts.pref }];}
  if (sql.startsWith("SELECT o.id")) {return [offerRow()];}
  return undefined;
});

test("offers: sending an offer stores it, notifies the recipient and returns the offer", async () => {
  const w = offerWorld();
  const res = await w.call("POST", `/api/v1/profiles/${OTHER}/offer`, { message: "join us", postingId: POSTING });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.data, {
    id: OFFER, sender: { id: ME, displayName: "Ada", kind: "PERSON", companyName: null, headline: "", avatarUrl: "/api/v1/uploads/images/me.png" },
    recipient: { id: OTHER, displayName: "Bob", kind: "PERSON", companyName: null, headline: "", avatarUrl: null }, message: "join us",
    posting: {
      id: POSTING, title: "Backend", company: "Acme", imageUrl: "/api/v1/uploads/images/logo.png",
      location: "서울 강남구", careerMin: 5, careerMax: null, deadline: "2026-11-20",
    },
    status: "SENT", readAt: null, respondedAt: null, canSend: false, createdAt: "2026-10-22T00:00:00Z", archivedAt: null,
  });
  const insert = w.seen.find((c) => c.sql.startsWith("INSERT INTO offers"))!;
  assert.deepEqual(insert.params.slice(1, 5), [ME, OTHER, "join us", POSTING]);
  const note = w.seen.find((c) => c.sql.startsWith("INSERT INTO notifications"))!;
  assert.deepEqual(note.params.slice(1, 5), [OTHER, "OFFER", "새 제안", "join us"]);
});

test("offers: an English recipient is told about a new offer in English", async () => {
  const w = offerWorld({ locale: "en" });
  const res = await w.call("POST", `/api/v1/profiles/${OTHER}/offer`, { message: "join us", postingId: POSTING });
  assert.equal(res.status, 201);
  const note = w.seen.find((c) => c.sql.startsWith("INSERT INTO notifications"))!;
  assert.deepEqual(note.params.slice(1, 5), [OTHER, "OFFER", "New offer", "join us"]);
});

test("offers: a sender that belongs to a company is a COMPANY party", async () => {
  const w = world((sql) => (sql.startsWith("SELECT oa.archived_at, o.id") ? [offerRow({ sender_company: "그린티켓" })] : undefined));
  const res = await w.call<{ sender: { kind: string; companyName: string }; recipient: { kind: string } }>("GET", `/api/v1/me/offers/${OFFER}`);
  assert.equal(res.status, 200);
  const offer = res.body.data;
  assert.deepEqual([offer.sender.kind, offer.sender.companyName, offer.recipient.kind], ["COMPANY", "그린티켓", "PERSON"]);
});

test("offers: a recipient who muted offer notifications gets no notification row", async () => {
  const w = offerWorld({ pref: false });
  const res = await w.call("POST", `/api/v1/profiles/${OTHER}/offer`, { message: "hi" });
  assert.equal(res.status, 201);
  assert.equal(w.seen.find((c) => c.sql.startsWith("INSERT INTO offers"))!.params[4], null);
  assert.equal(w.seen.some((c) => c.sql.startsWith("INSERT INTO notifications")), false);
});

test("offers: sending is refused for self, closed postings, hidden or closed profiles and duplicates", async () => {
  const dup = Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
  const cases: Array<[ReturnType<typeof offerWorld>, string, unknown, number, string]> = [
    [offerWorld(), ME, { message: "hi" }, 400, "VALIDATION_ERROR"],
    [offerWorld(), OTHER, { message: "" }, 400, "VALIDATION_ERROR"],
    [offerWorld(), OTHER, { message: "hi", status: "ACCEPTED" }, 400, "VALIDATION_ERROR"],
    [offerWorld({ verified: false }), OTHER, { message: "hi" }, 403, "COMPANY_NOT_VERIFIED"],
    [offerWorld({ posting: false }), OTHER, { message: "hi", postingId: POSTING }, 404, "NOT_FOUND"],
    [offerWorld({ profile: null }), OTHER, { message: "hi" }, 404, "NOT_FOUND"],
    [offerWorld({ profile: { user_id: OTHER, open_to_offers: true, profile_public: false } }), OTHER, { message: "hi" }, 404, "NOT_FOUND"],
    [offerWorld({ profile: { user_id: OTHER, open_to_offers: "f", profile_public: true } }), OTHER, { message: "hi" }, 403, "FORBIDDEN"],
    [offerWorld({ insert: dup }), OTHER, { message: "hi" }, 409, "CONFLICT"],
    [offerWorld({ insert: new Error("db down") }), OTHER, { message: "hi" }, 500, "INTERNAL"],
  ];
  for (const [w, target, body, status, code] of cases) {
    resetLimits();
    const res = await w.call("POST", `/api/v1/profiles/${target}/offer`, body);
    assert.equal(res.status, status, JSON.stringify(body));
    assert.equal(res.body.error?.code, code);
    assert.equal(w.seen.some((c) => c.sql.startsWith("INSERT INTO notifications")), false);
  }
});

test("offers: messages are listed only for a participant and paginate", async () => {
  const w = world((sql, params) => {
    if (sql.startsWith("SELECT oa.archived_at, o.id")) {return params[0] === OFFER && params[1] === ME ? [offerRow({ status: "ACCEPTED" })] : [];}
    if (sql.includes("FROM offer_messages m")) {
      return [
        { id: "f3000000-0000-4000-8000-000000000002", offer_id: OFFER, sender_id: OTHER, sender_name: "Bob", body: "hey", created_at: "2026-10-22T00:00:02Z" },
        { id: "f3000000-0000-4000-8000-000000000001", offer_id: OFFER, sender_id: ME, sender_name: "Ada", body: null, created_at: "2026-10-22T00:00:01Z" },
      ].slice(0, Number(params.at(-1)));
    }
    return undefined;
  });
  const res = await w.call("GET", `/api/v1/me/offers/${OFFER}/messages?limit=1`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, [{ id: "f3000000-0000-4000-8000-000000000002", offerId: OFFER, sender: { id: OTHER, displayName: "Bob" }, body: "hey", createdAt: "2026-10-22T00:00:02Z" }]);
  assert.equal(res.body.page?.hasMore, true);
  const lookup = w.seen.find((c) => c.sql.startsWith("SELECT oa.archived_at, o.id"))!;
  assert.match(lookup.sql, /WHERE o\.id = \$1 AND \(\(o\.sender_id = \$2 AND CASE .*? END\) OR o\.profile_user_id = \$2\) AND NOT /s);
  await w.call("GET", `/api/v1/me/offers/${OFFER}/messages?cursor=${res.body.page.nextCursor}`);
  assert.match(w.seen.at(-1)!.sql, /AND \(m\.created_at, m\.id\) < \(\$2, \$3\)/);

  const stranger = await w.call("GET", `/api/v1/me/offers/${LINK}/messages`);
  assert.equal(stranger.status, 404);
});

{
const USER = "12345678-1234-4678-9234-567812345678";
const POSTING = "11111111-1111-4111-8111-111111111111";
const APP = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-10-21T00:00:00Z");
const ENV = { APP_ENV: "production" };

test("deleting a device with a malformed percent-encoding is a 400, not a 500", async () => {
  const { handle } = await import("../src/handler.ts");
  const { query } = recorder();
  const res = await handle(new Request("https://core.example/api/v1/me/devices/%E0%A4%A", {
    method: "DELETE", headers: { authorization: "Bearer t" },
  }), ENV, { query, now: () => NOW });
  assert.equal(res.status, 400);
});

test("registering a device token unbinds it from any other account in the same statement", async () => {
  const { handle } = await import("../src/handler.ts");
  const { calls, query } = recorder();
  const res = await handle(postJson("/api/v1/me/devices", { token: "ExponentPushToken[abc]", platform: "ios" }, "00000000-0000-4000-8000-00000000000a"),
    ENV, { query, now: () => NOW });
  assert.equal(res.status, 201);
  const write = calls.find((c) => c.sql.includes("INSERT INTO user_devices"));
  assert.ok(write);
  assert.match(write.sql, /DELETE FROM user_devices WHERE token = \$2 AND user_id <> \$1/);
});

test("an offer may only attach a posting of the sender's own company", async () => {
  const { handle } = await import("../src/handler.ts");
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM personal_company_verifications")) {return [{ verified: 1 }];}
    if (sql.includes("FROM job_postings")) {return sql.includes("company_members") ? [] : [{ id: POSTING }];}
    return null;
  });
  const res = await handle(postJson(`/api/v1/profiles/${APP}/offer`, { message: "join", postingId: POSTING }, "00000000-0000-4000-8000-00000000000b"),
    ENV, { query, now: () => NOW });
  assert.equal(res.status, 404);
  assert.equal(calls.some((c) => c.sql.startsWith("INSERT INTO offers")), false);
});

test("a second accept that loses the race gets 409 instead of overwriting the decision", async () => {
  const { handle } = await import("../src/handler.ts");
  const OFFER = "60000000-0000-4000-8000-000000000001";
  const { query } = recorder((sql) => {
    if (sql.startsWith("SELECT oa.archived_at, o.id")) {return [{ id: OFFER, sender_id: APP, profile_user_id: USER, status: "SENT", created_at: "2026-10-01T00:00:00Z" }];}
    if (sql.startsWith("UPDATE offers")) {return sql.includes("status IN ('SENT', 'READ')") ? [] : [{ id: OFFER }];}
    return null;
  });
  const res = await handle(postJson(`/api/v1/me/offers/${OFFER}/decline`, {}, "00000000-0000-4000-8000-00000000000c"), ENV, { query, now: () => NOW });
  assert.equal(res.status, 409);
});
}


const storedNote = (kind: string, conversation: string | null) => ({ id: crypto.randomUUID(), target: JSON.stringify({ kind, id: "x1" }), conversation_id: conversation, created_at: "2026-10-02T00:00:00Z" });

test("notifications: a job target with a conversation names the conversation", async () => {
  const w = world((sql) => (sql.includes("FROM notifications WHERE user_id = $1") ? [storedNote("job", "c1"), storedNote("job", null), storedNote("document", "c1")] : undefined));
  const list = await w.call("GET", "/api/v1/me/notifications");
  assert.deepEqual(list.body.data.map((item: Row) => item.target), [{ kind: "conversation", id: "c1" }, { kind: "job", id: "x1" }, { kind: "document", id: "x1" }]);
});
