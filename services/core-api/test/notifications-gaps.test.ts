import assert from "node:assert/strict";
import { test } from "node:test";

import type { QueryResult, Row } from "../src/db.ts";
import { handle } from '../src/handler.ts';
import { watchNotices } from "../src/routes/notification-watches.ts";
import type { CoreEnv, Deps } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";
import type { Ctx, UserRow } from "../src/types.ts";

const readJson = async <T>(res: Response): Promise<T> => {
  const body: T = await res.json();
  return body;
};

const USER = "12345678-1234-5678-1234-567812345678";
const OTHER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const POST = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PARENT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OFFER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const CONV = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const NOW = "2026-10-21T00:00:00.000Z";

const PUSH_USER: UserRow = {
  id: USER, displayName: "Ada", locale: "ko", email: "ada@example.com", provider: "email", plan: "FREE",
  subscriptionStatus: "NONE", stripeCustomerId: null, periodEndsAt: null, createdAt: NOW,
  accountType: "PERSONAL", companyId: null, companyRole: null,
};

type Call = { sql: string; params: Array<unknown> };

const env = (extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "production", MANAGED_AI: "1", ...extra,
});

const deps = (query: Deps["query"], fetchImpl?: typeof fetch): Deps => ({
  query, now: () => new Date(NOW), fetch: fetchImpl,
});

const authed = (seen: Array<Call>, extra: Deps["query"]): Deps["query"] => async (sql, params = []) => {
  seen.push({ sql, params });
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("access_tokens")) {
    return {
      rows: [{
        id: USER, display_name: "Ada", locale: "ko", plan: "FREE", subscription_status: "NONE",
        created_at: NOW, token_expires_at: "2099-01-01T00:00:00Z", is_employer: false,
      }],
      rowCount: 1,
    };
  }
  if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {
    return { rows: [{ id: "11111111-1111-4111-8111-111111111111" }], rowCount: 1 };
  }
  if (sql.includes("idempotency_keys")) {return { rows: [], rowCount: 0 };}
  if (sql.includes("is_employer") && sql.includes("FROM users") && !sql.includes("access_tokens") && !sql.includes("ou.is_employer")) {
    return { rows: [{ is_employer: false, display_name: "Ada" }], rowCount: 1 };
  }
  return extra(sql, params);
};

const empty: QueryResult = { rows: [], rowCount: 0 };

const post = (path: string, body: unknown, key = "44444444-4444-4444-8444-444444444444"): Request => new Request("https://core.example" + path, {
  method: "POST",
  headers: {
    authorization: "Bearer secret-token",
    "content-type": "application/json",
    "idempotency-key": key,
  },
  body: JSON.stringify(body),
});

const titles = (seen: Array<Call>): Array<unknown> => seen
  .flatMap((call) => (call.sql.includes("INSERT INTO notifications") ? [call.params[3]] : []));

test("a reply stores parentId and tells the parent author", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(
    post(`/api/v1/posts/${POST}/comments`, { body: "동의해요", parentId: PARENT }),
    env(),
    deps(authed(seen, async (sql) => {
      if (sql.includes("FROM posts")) {return { rows: [{ id: POST, user_id: OTHER, title: "글" }], rowCount: 1 };}
      if (sql.includes("FROM post_comments")) {
        return { rows: [{ id: PARENT, user_id: "99999999-9999-4999-8999-999999999999" }], rowCount: 1 };
      }
      return empty;
    })),
  );
  assert.equal(res.status, 201);
  const body = await readJson<{ data: { parentId: string } }>(res);
  assert.equal(body.data.parentId, PARENT);
  const insert = seen.find((call) => call.sql.includes("INSERT INTO post_comments"));
  assert.ok(insert);
  assert.match(insert.sql, /parent_id/);
  assert.equal(insert.params.includes(PARENT), true);
  assert.equal(titles(seen).includes("답글을 남겼어요"), true);
  assert.equal(titles(seen).includes("새 댓글"), true);
});

test("a reply tells an English reader in English", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(
    post(`/api/v1/posts/${POST}/comments`, { body: "동의해요", parentId: PARENT }),
    env(),
    deps(authed(seen, async (sql) => {
      if (sql.includes("SELECT locale FROM users")) {return { rows: [{ locale: "en" }], rowCount: 1 };}
      if (sql.includes("FROM posts")) {return { rows: [{ id: POST, user_id: OTHER, title: "글" }], rowCount: 1 };}
      if (sql.includes("FROM post_comments")) {
        return { rows: [{ id: PARENT, user_id: "99999999-9999-4999-8999-999999999999" }], rowCount: 1 };
      }
      return empty;
    })),
  );
  assert.equal(res.status, 201);
  assert.equal(titles(seen).includes("New reply to your comment"), true);
  assert.equal(titles(seen).includes("New comment"), true);
});

test("ai-done is a job route and pushes with or without an Expo access token", async () => {
  resetLimits();
  const missing = await handle(new Request("https://core.example/api/v1/internal/notifications/ai-done", {
    method: "POST",
    headers: { authorization: "Bearer job-secret", "content-type": "application/json" },
    body: JSON.stringify({ userId: USER, conversationId: CONV }),
  }), env(), deps(async () => empty));
  assert.equal(missing.status, 503);

  resetLimits();
  const denied = await handle(new Request("https://core.example/api/v1/internal/notifications/ai-done", {
    method: "POST",
    headers: { authorization: "Bearer wrong", "content-type": "application/json" },
    body: JSON.stringify({ userId: USER, conversationId: CONV }),
  }), env({ INTERNAL_JOB_TOKEN: "job-secret" }), deps(async () => empty));
  assert.equal(denied.status, 401);

  resetLimits();
  const quiet: Array<Headers> = [];
  const seen: Array<Call> = [];
  const quietRes = await handle(new Request("https://core.example/api/v1/internal/notifications/ai-done", {
    method: "POST",
    headers: { authorization: "Bearer job-secret", "content-type": "application/json" },
    body: JSON.stringify({ userId: USER, conversationId: CONV, jobId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }),
  }), env({ INTERNAL_JOB_TOKEN: "job-secret" }), deps(async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("FROM conversations")) {
      return { rows: [{ bot_id: null, notifications_muted: null, display_name: null, last_message_preview: null, unread: null, allowed: true }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO notification_dedupes")) {return { rows: [{ dedupe_key: String(params[0]) }], rowCount: 1 };}
    if (sql.includes("user_settings")) {return { rows: [{ enabled: true }], rowCount: 1 };}
    if (sql.includes("user_devices")) {return { rows: [{ token: "ExponentPushToken[abc]", app: "push" }], rowCount: 1 };}
    return empty;
  }, async (_input, init) => {
    quiet.push(new Headers(init?.headers));
    return new Response("{}", { status: 200 });
  }));
  assert.equal(quietRes.status, 201);
  const inserted = seen.find((call) => call.sql.includes("INSERT INTO notifications"));
  assert.ok(inserted);
  assert.equal(inserted.params.includes("AI_DONE"), true);
  assert.equal(inserted.params.includes(USER), true);
  assert.deepEqual(quiet.map((headers) => headers.has("authorization")), [false]);

  resetLimits();
  const pushed: Array<{ url: string; authorization: string; body: string }> = [];
  const loud = await handle(new Request("https://core.example/api/v1/internal/notifications/ai-done", {
    method: "POST",
    headers: { authorization: "Bearer job-secret", "content-type": "application/json" },
    body: JSON.stringify({ userId: USER, conversationId: CONV, jobId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }),
  }), env({ INTERNAL_JOB_TOKEN: "job-secret", EXPO_ACCESS_TOKEN: "expo-secret" }), deps(async (sql, params = []) => {
    if (sql.includes("FROM conversations")) {
      return { rows: [{ bot_id: null, notifications_muted: null, display_name: null, last_message_preview: null, unread: null, allowed: true }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO notification_dedupes")) {return { rows: [{ dedupe_key: String(params[0]) }], rowCount: 1 };}
    if (sql.includes("user_settings")) {return { rows: [{ enabled: true }], rowCount: 1 };}
    if (sql.includes("user_devices")) {return { rows: [{ token: "ExponentPushToken[abc]", app: "push" }], rowCount: 1 };}
    return empty;
  }, async (input, init) => {
    pushed.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization") ?? "",
      body: String(init?.body ?? ""),
    });
    return new Response("{}", { status: 200 });
  }));
  assert.equal(loud.status, 201);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].url, "https://exp.host/--/api/v2/push/send");
  assert.equal(pushed[0].authorization, "Bearer expo-secret");
  assert.match(pushed[0].body, /ExponentPushToken\[abc\]/);
});

test("the notification job writes one D-3 deadline and one due reminder", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(new Request("https://core.example/api/v1/internal/notifications/run", {
    method: "POST",
    headers: { authorization: "Bearer job-secret" },
  }), env({ INTERNAL_JOB_TOKEN: "job-secret" }), deps(async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("FROM bots b")) {return empty;}
    if (sql.includes("FROM bookmarks")) {
      assert.equal(params[0], "2026-10-24");
      return { rows: [{ user_id: OTHER, id: POST, title: "Backend" }], rowCount: 1 };
    }
    if (sql.includes("FROM calendar_events")) {
      return { rows: [{ id: "ffffffff-ffff-4fff-8fff-ffffffffffff", user_id: OTHER, title: "커피챗" }], rowCount: 1 };
    }
    if (sql.includes("notification_dedupes") && sql.includes("INSERT")) {
      return { rows: [{ dedupe_key: String(params[0]) }], rowCount: 1 };
    }
    if (sql.includes("FROM user_settings")) {return { rows: [{ enabled: true }], rowCount: 1 };}
    return empty;
  }));
  assert.equal(res.status, 200);
  const notes = seen.filter((call) => call.sql.includes("INSERT INTO notifications"));
  assert.equal(notes.length, 2);
  assert.equal(notes.some((call) => call.params.includes("DEADLINE")), true);
  assert.equal(notes.some((call) => call.params.includes("Backend")), true);
  assert.equal(notes.some((call) => call.params.includes("커피챗")), true);
});

const BOT = "b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0";
const THREAD = "c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0";
const INTERVIEW = "d0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d0";
const DEADLINE_KEY = `deadline:${USER}:${POST}:2026-10-24`;

type RunState = {
  claimed: Set<string>;
  messages: Array<Array<unknown>>;
  notices: Array<Array<unknown>>;
  cards: Array<Array<unknown>>;
  devices: Array<Array<unknown>>;
  pushes: Array<string>;
  seen: Array<Call>;
};

const runState = (): RunState => ({ claimed: new Set(), messages: [], notices: [], cards: [], devices: [], pushes: [], seen: [] });

const runRoute = async (
  state: RunState,
  opts: {
    now?: Date;
    briefingDeadlines?: (sql: string, params: Array<unknown>) => Array<Row>;
    briefingInterviews?: (sql: string, params: Array<unknown>) => Array<Row>;
    dueDeadlines?: (state: RunState, params: Array<unknown>) => Array<Row>;
    zones?: Array<string>;
  } = {},
): Promise<Response> => handle(new Request("https://core.example/api/v1/internal/notifications/run", {
  method: "POST",
  headers: { authorization: "Bearer job-secret" },
}), env({ INTERNAL_JOB_TOKEN: "job-secret", EXPO_ACCESS_TOKEN: "expo-secret" }), {
  now: () => opts.now ?? new Date(NOW),
  fetch: async (_input, init) => {
    state.pushes.push(String(init?.body ?? ""));
    return new Response("{}", { status: 200 });
  },
  query: async (sql, params = []) => {
    state.seen.push({ sql, params });
    if (sql.includes("JOIN bookmarks")) {
      const rows = opts.briefingDeadlines?.(sql, params) ?? [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("JOIN calendar_events")) {
      const rows = opts.briefingInterviews?.(sql, params) ?? [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("AS kind FROM job_postings") && sql.includes("UNION ALL")) {
      const postingIds = Array.isArray(params[0]) ? params[0].map(String) : [];
      const eventIds = Array.isArray(params[1]) ? params[1].map(String) : [];
      const rows = [
        ...postingIds.map((id) => ({ id, kind: "posting" })),
        ...eventIds.map((id) => ({ id, kind: "calendar_event" })),
      ];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM bookmarks")) {
      const rows = opts.dueDeadlines?.(state, params) ?? [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM calendar_events") || sql.includes("FROM bots b JOIN job_postings")) {return empty;}
    if (sql.startsWith("INSERT INTO notification_dedupes") && sql.includes("VALUES ($1, $2::timestamptz)")) {
      const key = String(params[0]);
      if (state.claimed.has(key)) {return empty;}
      state.claimed.add(key);
      return { rows: [{ dedupe_key: key }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO messages")) {
      state.messages.push(params);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO chat_events")) {
      state.cards.push(params);
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO notifications")) {
      state.notices.push(params);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM user_devices")) {
      state.devices.push(params);
      return { rows: [{ token: "ExponentPushToken[brief]", app: "push-bot" }], rowCount: 1 };
    }
    if (sql.includes("DISTINCT time_zone_of(id)") && opts.zones) {
      const rows = opts.zones.map((zone) => ({ zone }));
      return { rows, rowCount: rows.length };
    }
    return empty;
  },
});

const briefingDeadlineRow = (): Row => ({
  user_id: USER, id: POST, title: "백엔드 개발자", bot_id: BOT, conversation_id: THREAD,
});

const briefingInterviewRow = (): Row => ({
  user_id: USER, id: INTERVIEW, title: "기술 면접", starts_at: "2026-10-22T01:00:00.000Z", bot_id: BOT, conversation_id: THREAD,
});

test("the daily briefing groups a D-3 bookmark and tomorrow's interview into one Push Bot message and push", async () => {
  resetLimits();
  const state = runState();
  const res = await runRoute(state, {
    briefingDeadlines: () => [briefingDeadlineRow()],
    briefingInterviews: () => [briefingInterviewRow()],
    dueDeadlines: (current) => (current.claimed.has(DEADLINE_KEY)
      ? []
      : [{ user_id: USER, id: POST, title: "백엔드 개발자" }]),
  });
  assert.equal(res.status, 200);
  assert.deepEqual((await readJson<{ data: unknown }>(res)).data, { briefings: 1, deadlines: 0, reminders: 0, watched: 0 });
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0][2], THREAD);
  assert.equal(state.messages[0][3], "오늘 챙길 일이에요.\n\n마감 3일 전\n- 백엔드 개발자\n\n내일 면접\n- 10:00 기술 면접");
  assert.equal(state.claimed.has(`briefing:${USER}:2026-10-21`), true);
  assert.equal(state.claimed.has(DEADLINE_KEY), true, "the briefing claims the D-3 key before the deadline step");
  assert.equal(state.notices.length, 1, "no separate DEADLINE notice for the same posting");
  const notice = state.notices[0];
  assert.equal(notice[1], USER);
  assert.equal(notice[2], "AI_DONE");
  assert.equal(notice[3], "오늘 챙길 일이 있어요");
  assert.equal(notice[4], "백엔드 개발자");
  assert.deepEqual(JSON.parse(String(notice[5])), { kind: "bot", id: BOT });
  assert.equal(notice[8], "bot");
  assert.deepEqual(state.devices[0], [USER, "bot", "push-bot"]);
  const push = JSON.parse(state.pushes[0])[0];
  assert.equal(push.title, "오늘 챙길 일이 있어요");
  assert.equal(push.body, "2건: 백엔드 개발자 외");
  assert.equal(push.data.navigate, `/bots/${BOT}`);
  const deadlineQuery = state.seen.find((call) => call.sql.includes("JOIN bookmarks"));
  assert.ok(deadlineQuery);
  assert.equal(deadlineQuery.params[0], "2026-10-24");
  assert.match(deadlineQuery.sql, /a\.stage IN \('DISCOVERED', 'PREPARING', 'READY'\)/);
  const interviewQuery = state.seen.find((call) => call.sql.includes("JOIN calendar_events"));
  assert.ok(interviewQuery);
  assert.deepEqual(interviewQuery.params, ["2026-10-21T15:00:00.000Z", "2026-10-22T15:00:00.000Z", "Asia/Seoul"]);
  assert.match(interviewQuery.sql, /e\.type = 'INTERVIEW'/);
});

test("an English account gets the briefing card, message and push in English", async () => {
  resetLimits();
  const state = runState();
  const res = await runRoute(state, {
    briefingDeadlines: () => [{ ...briefingDeadlineRow(), locale: "en" }],
    briefingInterviews: () => [{ ...briefingInterviewRow(), locale: "en" }],
    dueDeadlines: () => [],
  });
  assert.equal(res.status, 200);
  assert.equal(state.messages[0][3], "Here's what's on for today.\n\nDue in 3 days\n- 백엔드 개발자\n\nInterview tomorrow\n- 10:00 AM Korean time, 기술 면접");
  assert.equal(state.notices[0][3], "For today");
  assert.equal(state.notices[0][4], "백엔드 개발자");
  const push = JSON.parse(state.pushes[0])[0];
  assert.equal(push.title, "For today");
  assert.equal(push.body, "백엔드 개발자 and 1 more");
  const card = JSON.parse(String(state.cards[0][1]));
  assert.equal(card.heading, "For today");
  assert.equal(card.title, "For today");
  assert.equal(card.summary, "2 items");
  assert.deepEqual(card.bullets, ["- 백엔드 개발자", "- 10:00 AM Korean time, 기술 면접"]);
});

test("an English briefing in New York names no zone", async () => {
  resetLimits();
  const state = runState();
  const res = await runRoute(state, {
    zones: ["America/New_York"],
    briefingInterviews: (_sql, params) => (
      params.includes("America/New_York") ? [{ ...briefingInterviewRow(), locale: "en" }] : []
    ),
    dueDeadlines: () => [],
  });
  assert.equal(res.status, 200);
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0][3], "Here's what's on for today.\n\nInterview tomorrow\n- 9:00 PM 기술 면접");
});

test("a second briefing run on the same Korea day sends nothing new", async () => {
  resetLimits();
  const state = runState();
  const opts = {
    briefingDeadlines: () => [briefingDeadlineRow()],
    briefingInterviews: () => [briefingInterviewRow()],
    dueDeadlines: (current: RunState) => (current.claimed.has(DEADLINE_KEY)
      ? []
      : [{ user_id: USER, id: POST, title: "백엔드 개발자" }]),
  };
  const first = await runRoute(state, opts);
  assert.equal((await readJson<{ data: { briefings: number } }>(first)).data.briefings, 1);
  resetLimits();
  const second = await runRoute(state, opts);
  assert.equal(second.status, 200);
  assert.deepEqual((await readJson<{ data: unknown }>(second)).data, { briefings: 0, deadlines: 0, reminders: 0, watched: 0 });
  assert.equal(state.messages.length, 1);
  assert.equal(state.notices.length, 1);
  assert.equal(state.pushes.length, 1);
});

test("the briefing claims the Korea deadline day, so the next UTC day's deadline run cannot push the posting again", async () => {
  resetLimits();
  const state = runState();
  const briefingDays: Array<unknown> = [];
  const deadlineDays: Array<unknown> = [];
  const kstDeadline = "2026-10-25";
  const opts = {
    now: new Date("2026-10-21T23:30:00.000Z"),
    briefingDeadlines: (_sql: string, params: Array<unknown>) => {
      briefingDays.push(params[0]);
      return [briefingDeadlineRow()];
    },
    dueDeadlines: (current: RunState, params: Array<unknown>) => {
      deadlineDays.push(params[0]);
      if (params[0] !== kstDeadline) {return [];}
      return current.claimed.has(`deadline:${USER}:${POST}:${kstDeadline}`)
        ? []
        : [{ user_id: USER, id: POST, title: "백엔드 개발자" }];
    },
  };
  const first = await runRoute(state, opts);
  assert.equal(first.status, 200);
  assert.deepEqual((await readJson<{ data: unknown }>(first)).data, { briefings: 1, deadlines: 0, reminders: 0, watched: 0 });
  assert.deepEqual(briefingDays, ["2026-10-25"]);
  assert.deepEqual(deadlineDays, ["2026-10-24"], "at 23:30 UTC the deadline step still looks at the UTC day");
  assert.equal(state.claimed.has(`briefing:${USER}:2026-10-22`), true);
  assert.equal(state.claimed.has(`deadline:${USER}:${POST}:${kstDeadline}`), true);
  assert.equal(state.notices.length, 1);

  resetLimits();
  const second = await runRoute(state, { ...opts, now: new Date("2026-10-22T00:30:00.000Z") });
  assert.equal(second.status, 200);
  assert.deepEqual((await readJson<{ data: unknown }>(second)).data, { briefings: 0, deadlines: 0, reminders: 0, watched: 0 });
  assert.deepEqual(deadlineDays, ["2026-10-24", "2026-10-25"]);
  assert.equal(state.notices.length, 1, "the later UTC run must not push the same posting again");
  assert.equal(state.messages.length, 1);
});

test("two conversations on the Push Bot still get one message with each item once", async () => {
  resetLimits();
  const state = runState();
  const otherThread = "abababab-abab-4aba-8aba-abababababab";
  const onePerBot = (sql: string, row: Row): Array<Row> => (sql.includes("LEFT JOIN LATERAL")
    ? [row]
    : [row, { ...row, conversation_id: otherThread }]);
  const res = await runRoute(state, {
    briefingDeadlines: (sql) => onePerBot(sql, briefingDeadlineRow()),
    briefingInterviews: (sql) => onePerBot(sql, briefingInterviewRow()),
  });
  assert.equal(res.status, 200);
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0][2], THREAD);
  assert.equal(state.messages[0][3], "오늘 챙길 일이에요.\n\n마감 3일 전\n- 백엔드 개발자\n\n내일 면접\n- 10:00 기술 면접");
  const queries = state.seen.filter((call) => call.sql.includes("JOIN bookmarks") || call.sql.includes("JOIN calendar_events"));
  assert.equal(queries.length, 2);
  assert.ok(queries.every((call) => call.sql.includes("LEFT JOIN LATERAL")));
});

test("a muted push bot or notify_deadline false keeps the briefing out of the thread and the push", async () => {
  for (const guard of ["NOT pb.notifications_muted", "COALESCE(s.notify_deadline, true)"]) {
    resetLimits();
    const state = runState();
    const onlyWithGuard = (sql: string): Array<Row> => (sql.includes(guard) ? [] : [briefingDeadlineRow()]);
    const onlyInterviewWithGuard = (sql: string): Array<Row> => (sql.includes(guard) ? [] : [briefingInterviewRow()]);
    const res = await runRoute(state, {
      briefingDeadlines: onlyWithGuard,
      briefingInterviews: onlyInterviewWithGuard,
    });
    assert.equal(res.status, 200);
    assert.deepEqual((await readJson<{ data: unknown }>(res)).data, { briefings: 0, deadlines: 0, reminders: 0, watched: 0 });
    assert.equal(state.messages.length, 0, guard);
    assert.equal(state.notices.length, 0, guard);
    assert.equal(state.pushes.length, 0, guard);
    assert.equal(state.claimed.size, 0, guard);
  }
});

test("before 08:00 Korea time the briefing does nothing", async () => {
  resetLimits();
  const state = runState();
  const res = await runRoute(state, {
    now: new Date("2026-10-20T22:59:00.000Z"),
    briefingDeadlines: () => [briefingDeadlineRow()],
    briefingInterviews: () => [briefingInterviewRow()],
  });
  assert.equal(res.status, 200);
  assert.deepEqual((await readJson<{ data: unknown }>(res)).data, { briefings: 0, deadlines: 0, reminders: 0, watched: 0 });
  assert.equal(state.seen.some((call) => call.sql.includes("JOIN bookmarks") || call.sql.includes("JOIN calendar_events")), false);
  assert.equal(state.messages.length, 0);
  assert.equal(state.notices.length, 0);
});

test("a user with nothing due gets no briefing", async () => {
  resetLimits();
  const state = runState();
  const res = await runRoute(state);
  assert.equal(res.status, 200);
  assert.deepEqual((await readJson<{ data: unknown }>(res)).data, { briefings: 0, deadlines: 0, reminders: 0, watched: 0 });
  assert.equal(state.claimed.size, 0);
  assert.equal(state.messages.length, 0);
  assert.equal(state.notices.length, 0);
});

test("an application already at APPLIED is not a briefing deadline without a bookmark", async () => {
  resetLimits();
  const state = runState();
  const res = await runRoute(state, {
    briefingDeadlines: (sql) => (sql.includes("a.stage IN ('DISCOVERED', 'PREPARING', 'READY')") ? [] : [briefingDeadlineRow()]),
  });
  assert.equal(res.status, 200);
  assert.deepEqual((await readJson<{ data: unknown }>(res)).data, { briefings: 0, deadlines: 0, reminders: 0, watched: 0 });
  assert.equal(state.messages.length, 0);
  assert.equal(state.notices.length, 0);
  assert.equal(state.claimed.size, 0);
});

test("accepting an offer and sending a message notify the other person", async () => {
  resetLimits();
  const offerRow = {
    id: OFFER, sender_id: OTHER, sender_name: "Bea", profile_user_id: USER, recipient_name: "Ada",
    message: "합류해요", posting_id: null, status: "READ", read_at: NOW, created_at: NOW,
    sender_company: "Acme", sender_headline: "Recruiter", sender_avatar: "avatars/bea.png", sender_acts: true,
  };
  const seen: Array<Call> = [];
  const accepted = await handle(
    post(`/api/v1/me/offers/${OFFER}/accept`, {}, "55555555-5555-4555-8555-555555555555"),
    env(),
    deps(authed(seen, async (sql) => {
      if (sql.startsWith("UPDATE offers")) {return { rows: [{ id: offerRow.id }], rowCount: 1 };}
      if (sql.includes("FROM offers")) {return { rows: [offerRow], rowCount: 1 };}
      if (sql.includes("user_settings")) {return { rows: [{ enabled: true }], rowCount: 1 };}
      return empty;
    })),
  );
  assert.equal(accepted.status, 200);
  const acceptBody = await readJson<{ data: { sender: { companyName: string | null; headline: string; avatarUrl: string | null } } }>(accepted);
  assert.equal(acceptBody.data.sender.companyName, "Acme");
  assert.equal(acceptBody.data.sender.headline, "Recruiter");
  assert.equal(acceptBody.data.sender.avatarUrl, "/api/v1/uploads/images/avatars%2Fbea.png");
  const acceptNote = seen.find((call) => call.sql.includes("INSERT INTO notifications"));
  assert.ok(acceptNote);
  assert.equal(acceptNote.params.includes(OTHER), true);
  assert.equal(acceptNote.params.includes("제안을 수락했어요"), true);

  resetLimits();
  const messageSeen: Array<Call> = [];
  const message = await handle(
    post(`/api/v1/me/offers/${OFFER}/messages`, { body: "내일 봐요" }, "66666666-6666-4666-8666-666666666666"),
    env(),
    deps(authed(messageSeen, async (sql) => {
      if (sql.includes("FROM offers")) {return { rows: [{ ...offerRow, status: "ACCEPTED" }], rowCount: 1 };}
      if (sql.includes("user_settings")) {return { rows: [{ enabled: true }], rowCount: 1 };}
      return empty;
    })),
  );
  assert.equal(message.status, 201);
  const messageNote = messageSeen.find((call) => call.sql.includes("INSERT INTO notifications"));
  assert.ok(messageNote);
  assert.equal(messageNote.params.includes(OTHER), true);
  assert.equal(messageNote.params.includes("새 메시지"), true);
});

test("unread notification count is the unread rows", async () => {
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1/me/notifications/unread", {
    headers: { authorization: "Bearer secret-token" },
  }), env(), deps(authed([], async (sql) => {
    if (sql.includes("count(*)") && sql.includes("notifications")) {return { rows: [{ count: 3 }], rowCount: 1 };}
    return empty;
  })));
  assert.equal(res.status, 200);
  const body = await readJson<{ data: { count: number } }>(res);
  assert.equal(body.data.count, 3);
});

test("calendar stores a coffee chat and remindAt", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(
    post("/api/v1/calendar/events", {
      type: "COFFEE_CHAT",
      title: "커피챗",
      startsAt: "2026-10-24T01:00:00Z",
      endsAt: "2026-10-24T02:00:00Z",
      remindAt: "2026-10-23T01:00:00Z",
    }, "77777777-7777-4777-8777-777777777777"),
    env(),
    deps(authed(seen, async () => empty)),
  );
  assert.equal(res.status, 201);
  const body = await readJson<{ data: { type: string; remindAt: string | null } }>(res);
  assert.equal(body.data.type, "COFFEE_CHAT");
  assert.equal(body.data.remindAt, "2026-10-23T01:00:00Z");
  const insert = seen.find((call) => call.sql.includes("INSERT INTO calendar_events"));
  assert.ok(insert);
  assert.match(insert.sql, /remind_at/);
  assert.equal(insert.params.includes("2026-10-23T01:00:00.000Z"), true);
});

test("the notification job claims and filters in two statements, not per row", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const rows = Array.from({ length: 5 }, (_, i) => ({ user_id: OTHER, id: `p-${i}`, title: `T${i}` }));
  const res = await handle(new Request("https://core.example/api/v1/internal/notifications/run", {
    method: "POST",
    headers: { authorization: "Bearer job-secret" },
  }), env({ INTERNAL_JOB_TOKEN: "job-secret" }), deps(async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("FROM bookmarks")) {return { rows, rowCount: rows.length };}
    return empty;
  }));
  assert.equal(res.status, 200);
  assert.deepEqual((await readJson<{ data: unknown }>(res)).data, { briefings: 0, deadlines: 5, reminders: 0, watched: 0 });
  const picks = seen.filter((call) => call.sql.includes("notification_dedupes"));
  assert.equal(picks.length, 3);
  const [watch, ...deadlines] = [...picks].sort((a) => (a.sql.includes("FROM bots") ? -1 : 1));
  assert.ok(deadlines.every((call) => call.sql.includes("COALESCE(s.notify_deadline, true)")));
  assert.ok(watch.sql.includes("COALESCE(s.notify_ai_done, true)"));
  assert.equal(seen.some((call) => call.sql.startsWith("SELECT notify_deadline")), false);
});

test("push skips users in the deletion grace period", async () => {
  const { deliverPush } = await import("../src/push/notifier.ts");
  const seen: Array<string> = [];
  const sent: Array<string> = [];
  const url = new URL("https://core.example/");
  const ctx: Ctx = {
    request: new Request(url), url, rid: "t", user: PUSH_USER, now: new Date(NOW),
    env: { EXPO_ACCESS_TOKEN: "expo-secret" },
    deps: {
      query: async (sql: string) => {
        seen.push(sql);
        return { rows: [], rowCount: 0 };
      },
      fetch: async (input: RequestInfo | URL) => {
        sent.push(String(input));
        return new Response("{}");
      },
    },
  };
  await deliverPush(ctx, USER, "t", "b", {}, "push");
  assert.match(seen[0], /JOIN users u ON u\.id = d\.user_id WHERE d\.user_id = \$1 AND u\.deletion_requested_at IS NULL AND \(\$2 = 'bot' OR d\.app = 'push'\)/);
  assert.equal(sent.length, 0);
});

test("a company bot pushes once when its posting closes or its company opens a new posting", async () => {
  resetLimits();
  const pushed: Array<string> = [];
  const watched = [
    { user_id: OTHER, bot_id: "b-1", display_name: "모아페이", id: "p-closed", title: "백엔드 개발자", change: "closed", n: 1 },
    { user_id: OTHER, bot_id: "b-1", display_name: "모아페이", id: "p-new", title: "데이터 엔지니어", change: "new", n: 1 },
  ];
  const res = await handle(new Request("https://core.example/api/v1/internal/notifications/run", {
    method: "POST",
    headers: { authorization: "Bearer job-secret" },
  }), env({ INTERNAL_JOB_TOKEN: "job-secret" }), deps(async (sql, params = []) => {
    if (sql.includes("FROM bots b JOIN job_postings")) {
      assert.match(sql, /NOT b\.notifications_muted/);
      assert.match(sql, /ON CONFLICT \(dedupe_key\) DO NOTHING/);
      assert.match(sql, /'watch:new:' \|\| b\.user_id \|\| ':' \|\| src\.company_id/, "one row per user and company, not per posting");
      assert.match(sql, /GROUP BY b\.user_id, src\.company_id[\s\S]*LIMIT 500/, "a run reads at most 500 grouped rows");
      assert.match(sql, /notification_dedupes\.created_at < EXCLUDED\.created_at/, "a company key is claimed only by moving it forward");
      assert.doesNotMatch(sql, /company_name/, "no match by company name: names are not unique");
      assert.match(sql, /ORDER BY c\.change = 'closed' DESC/, "closes go before a backlog of new postings");
      assert.match(sql, /AND p\.created_at > \$3::timestamptz AND p\.created_at > base\.at/, "old postings leave before the join grows");
      assert.match(sql, /'watch:baseline'/, "the first run sets a baseline and announces nothing older");
      assert.match(sql, /NOT EXISTS \(SELECT 1 FROM bots own WHERE own\.user_id = b\.user_id AND own\.posting_id = p\.id/, "no news about a posting the user already has a bot for");
      return { rows: watched, rowCount: 2 };
    }
    if (sql.startsWith("INSERT INTO notifications ")) {pushed.push(JSON.stringify(params));}
    return empty;
  }));
  assert.equal(res.status, 200);
  assert.deepEqual((await readJson<{ data: unknown }>(res)).data, { briefings: 0, deadlines: 0, reminders: 0, watched: 2 });
  assert.equal(pushed.length, 2);
  const [closed, opened] = pushed;
  assert.ok(closed?.includes("공고가 마감됐어요") && closed.includes("p-closed"));
  assert.ok(opened?.includes("새 공고가 올라왔어요") && opened.includes("p-new"));
  assert.deepEqual(watchNotices(watched).map((notice) => notice.pushBody), [
    { ko: "백엔드 개발자 공고가 마감됐어요", en: "백엔드 개발자 is closed" },
    { ko: "모아페이에 새 공고가 올라왔어요: 데이터 엔지니어", en: "New at 모아페이: 데이터 엔지니어" },
  ]);
});

test("a company that opens many postings sends each user one push with the count", () => {
  const notices = watchNotices([
    { user_id: OTHER, bot_id: "b-1", display_name: "모아페이", id: "p-39", title: "공고 39", change: "new", n: 40 },
    { user_id: "u-2", bot_id: "b-2", display_name: "모아페이", id: "p-0", title: "공고 0", change: "new", n: 1 },
  ]);
  assert.deepEqual(notices[0], {
    userId: OTHER, type: "AI_DONE",
    title: { ko: "새 공고가 올라왔어요", en: "New job posting" },
    body: { ko: "모아페이에 새 공고 40개가 올라왔어요", en: "40 new job postings at 모아페이" },
    pushBody: { ko: "모아페이에 새 공고 40개가 올라왔어요", en: "40 new job postings at 모아페이" },
    target: { kind: "bot", id: "b-1" },
  });
  assert.equal(notices[1]?.target.id, "p-0", "a single new posting still opens the posting");
});

test("a failing posting watch still sends the deadline and reminder pushes", async () => {
  resetLimits();
  const sent: Array<string> = [];
  const res = await handle(new Request("https://core.example/api/v1/internal/notifications/run", {
    method: "POST",
    headers: { authorization: "Bearer job-secret" },
  }), env({ INTERNAL_JOB_TOKEN: "job-secret" }), deps(async (sql, params = []) => {
    if (sql.includes("FROM bots b JOIN job_postings")) {throw new Error("canceling statement due to statement timeout");}
    if (sql.includes("FROM bookmarks")) {return { rows: [{ user_id: OTHER, id: POST, title: "Backend" }], rowCount: 1 };}
    if (sql.includes("FROM calendar_events")) {return { rows: [{ id: "ffffffff-ffff-4fff-8fff-ffffffffffff", user_id: OTHER, title: "커피챗" }], rowCount: 1 };}
    if (sql.startsWith("INSERT INTO notifications ")) {sent.push(String(params[3]));}
    return empty;
  }));
  assert.equal(res.status, 200);
  assert.deepEqual((await readJson<{ data: unknown }>(res)).data, { briefings: 0, deadlines: 1, reminders: 1, watched: 0 });
  assert.deepEqual(sent, ["Backend", "커피챗"]);
});

test("without the redis queue a run commits its claims before any push, so a crash cannot resend a delivered push", async () => {
  resetLimits();
  const log: Array<string> = [];
  const rows = [{ user_id: OTHER, id: "p-1", title: "T1" }, { user_id: OTHER, id: "p-2", title: "T2" }];
  const base: Deps["query"] = async (sql) => {
    if (sql.includes("FROM bookmarks")) {
      log.push("claim");
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("INSERT INTO notifications ")) {
      log.push("send");
      if (log.filter((step) => step === "send").length === 2) {throw new Error("worker died");}
    }
    return empty;
  };
  const transaction: Deps["transaction"] = async (work) => {
    log.push("begin");
    try {
      const out = await work(base);
      log.push("commit");
      return out;
    } catch (error) {
      log.push("rollback");
      throw error;
    }
  };
  const res = await handle(new Request("https://core.example/api/v1/internal/notifications/run", {
    method: "POST",
    headers: { authorization: "Bearer job-secret" },
  }), env({ INTERNAL_JOB_TOKEN: "job-secret" }), { ...deps(base), transaction });
  assert.equal(res.status, 500);
  assert.deepEqual(log, ["claim", "send", "send"]);
});
