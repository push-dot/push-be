import assert from "node:assert/strict";
import { test } from "node:test";

import type { QueryResult } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";

const jsonOf = <T>(res: Response): Promise<T> => res.json();

const USER = "12345678-1234-5678-1234-567812345678";
const NOW = "2026-10-21T00:00:00.000Z";

type Call = { sql: string; params: Array<unknown> };

type SettingsState = {
  notify_deadline: boolean;
  notify_offer: boolean;
  notify_comment: boolean;
  notify_ai_done: boolean;
  notify_application_stage: boolean;
  locale: string;
  profile_public: boolean;
  career_status_visibility: string;
  hide_from_current_company: boolean;
  contact_visibility: string;
  default_tone: string;
  allow_ai_read_my_files: boolean;
  ai_access_mode: string | null;
};

const env = (): CoreEnv => ({ APP_ENV: "production", MANAGED_AI: "1" });
const deps = (query: Deps["query"]): Deps => ({ query, now: () => new Date(NOW) });
const empty: QueryResult = { rows: [], rowCount: 0 };

const initialState = (): SettingsState => ({
  notify_deadline: true,
  notify_offer: true,
  notify_comment: true,
  notify_ai_done: true,
  notify_application_stage: true,
  locale: "ko",
  profile_public: true,
  career_status_visibility: "everyone",
  hide_from_current_company: false,
  contact_visibility: "accepted",
  default_tone: "as_is",
  allow_ai_read_my_files: true,
  ai_access_mode: "AUTO",
});

const settingsRow = (state: SettingsState) => ({
  notify_deadline: state.notify_deadline,
  notify_offer: state.notify_offer,
  notify_comment: state.notify_comment,
  notify_ai_done: state.notify_ai_done,
  notify_application_stage: state.notify_application_stage,
  locale: state.locale,
  profile_public: state.profile_public,
  career_status_visibility: state.career_status_visibility,
  hide_from_current_company: state.hide_from_current_company,
  contact_visibility: state.contact_visibility,
  default_tone: state.default_tone,
  allow_ai_read_my_files: state.allow_ai_read_my_files,
  ai_access_mode: state.ai_access_mode,
});

const applyUpdate = (state: SettingsState, sql: string, params: Array<unknown>) => {
  const setClause = sql.slice(sql.indexOf(" SET ") + 5, sql.indexOf(" WHERE user_id"));
  for (const assignment of setClause.split(", ")) {
    const match = /^(\w+) = \$(\d+)$/.exec(assignment);
    if (!match) {continue;}
    Reflect.set(state, match[1], params[Number(match[2]) - 1]);
  }
};

const authed = (seen: Array<Call>, extra: Deps["query"]): Deps["query"] => async (sql, params = []) => {
  seen.push({ sql, params });
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("access_tokens")) {
    return {
      rows: [{
        id: USER, display_name: "Ada", locale: "ko", plan: "PRO", subscription_status: "NONE",
        created_at: NOW, token_expires_at: "2099-01-01T00:00:00Z", is_employer: false,
        email: "ada@push.app", provider: "email",
      }],
      rowCount: 1,
    };
  }
  if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "1" }], rowCount: 1 };}
  if (sql.includes("idempotency_keys")) {return empty;}
  if (sql.includes("is_employer") && sql.includes("FROM users") && !sql.includes("access_tokens")) {
    return { rows: [{ is_employer: false }], rowCount: 1 };
  }
  return extra(sql, params);
};

const patch = (body: unknown): Request => new Request("https://core.example/api/v1/me/settings", {
  method: "PATCH",
  headers: { authorization: "Bearer secret-token", "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("concurrent patches only SET their own columns so both changes survive", async () => {
  resetLimits();
  const state = initialState();
  const initial = { ...state };
  const updates: Array<Call> = [];
  let reads = 0;
  let releaseGate: ((value: void | PromiseLike<void>) => void) | undefined;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const query = authed([], async (sql, params = []) => {
    if (sql.includes("INSERT INTO user_settings")) {return empty;}
    if (sql.includes("FROM user_settings s JOIN users")) {
      reads += 1;
      if (reads <= 2) {
        if (reads === 2) {releaseGate?.();}
        await gate;
        return { rows: [{ ...initial }], rowCount: 1 };
      }
      return { rows: [settingsRow(state)], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE user_settings")) {
      updates.push({ sql, params });
      applyUpdate(state, sql, params);
      return empty;
    }
    return empty;
  });

  const [deadlineRes, modeRes] = await Promise.all([
    handle(patch({ notifyDeadline: false }), env(), deps(query)),
    handle(patch({ aiAccessMode: "BYPASS" }), env(), deps(query)),
  ]);

  assert.equal(deadlineRes.status, 200);
  assert.equal(modeRes.status, 200);
  assert.equal(updates.length, 2);
  const deadlineUpdate = updates.find((call) => /notify_deadline = \$\d+/.test(call.sql));
  const modeUpdate = updates.find((call) => /ai_access_mode = \$\d+/.test(call.sql));
  assert.ok(deadlineUpdate);
  assert.ok(modeUpdate);
  assert.doesNotMatch(deadlineUpdate.sql, /ai_access_mode|notify_offer|profile_public/);
  assert.doesNotMatch(modeUpdate.sql, /notify_deadline|notify_offer|profile_public/);
  assert.match(deadlineUpdate.sql, /updated_at = \$\d+/);
  assert.match(modeUpdate.sql, /updated_at = \$\d+/);
  assert.equal(state.notify_deadline, false);
  assert.equal(state.ai_access_mode, "BYPASS");
});

test("invalid types and enum values keep the existing validation errors", async () => {
  const query = authed([], async (sql) => {
    if (sql.includes("INSERT INTO user_settings")) {return empty;}
    if (sql.includes("user_settings")) {return { rows: [settingsRow(initialState())], rowCount: 1 };}
    return empty;
  });

  resetLimits();
  const badType = await handle(patch({ notifyDeadline: "yes" }), env(), deps(query));
  assert.equal(badType.status, 400);
  assert.equal((await jsonOf<{ error: { code: string } }>(badType)).error.code, "VALIDATION_ERROR");

  resetLimits();
  const badEnum = await handle(patch({ careerStatusVisibility: "friends" }), env(), deps(query));
  assert.equal(badEnum.status, 422);
  assert.equal((await jsonOf<{ error: { code: string } }>(badEnum)).error.code, "VALIDATION_ERROR");

  resetLimits();
  const badLocale = await handle(patch({ locale: "jp" }), env(), deps(query));
  assert.equal(badLocale.status, 422);
  assert.equal((await jsonOf<{ error: { code: string } }>(badLocale)).error.code, "VALIDATION_ERROR");
});

test("locale-only skips user_settings writes and an empty body returns current settings", async () => {
  resetLimits();
  const state = initialState();
  const settingsUpdates: Array<Call> = [];
  const userUpdates: Array<Call> = [];
  const query = authed([], async (sql, params = []) => {
    if (sql.includes("INSERT INTO user_settings")) {return empty;}
    if (sql.startsWith("UPDATE user_settings")) {
      settingsUpdates.push({ sql, params });
      applyUpdate(state, sql, params);
      return empty;
    }
    if (sql.startsWith("UPDATE users SET locale")) {
      userUpdates.push({ sql, params });
      state.locale = String(params[1]);
      return empty;
    }
    if (sql.includes("FROM user_settings s JOIN users")) {return { rows: [settingsRow(state)], rowCount: 1 };}
    return empty;
  });

  const localeRes = await handle(patch({ locale: "en" }), env(), deps(query));
  assert.equal(localeRes.status, 200);
  assert.equal((await jsonOf<{ data: { locale: string } }>(localeRes)).data.locale, "en");
  assert.equal(userUpdates.length, 1);
  assert.equal(settingsUpdates.length, 0);

  resetLimits();
  const emptyRes = await handle(patch({}), env(), deps(query));
  assert.equal(emptyRes.status, 200);
  const body = await jsonOf<{ data: { locale: string; notifyDeadline: boolean; aiAccessMode: string } }>(emptyRes);
  assert.equal(body.data.locale, "en");
  assert.equal(body.data.notifyDeadline, true);
  assert.equal(body.data.aiAccessMode, "AUTO");
  assert.equal(userUpdates.length, 1);
  assert.equal(settingsUpdates.length, 0);
});

test("an empty object and an unknown field write nothing; the same locale is still saved", async () => {
  const writes: Array<string> = [];
  const query = authed([], async (sql) => {
    if (sql.includes("INSERT INTO user_settings")) {return empty;}
    if (sql.startsWith("UPDATE")) {writes.push(sql);}
    if (sql.includes("FROM user_settings s JOIN users")) {return { rows: [settingsRow(initialState())], rowCount: 1 };}
    return empty;
  });
  const kept = () => writes.filter((sql) => !sql.includes("idempotency_keys") && !sql.includes("access_tokens"));
  for (const body of [{}, { somethingNew: true }]) {
    resetLimits();
    assert.equal((await handle(patch(body), env(), deps(query))).status, 200, JSON.stringify(body));
  }
  assert.deepEqual(kept(), []);
  resetLimits();
  assert.equal((await handle(patch({ notifyDeadline: true, locale: "ko", aiAccessMode: "AUTO" }), env(), deps(query))).status, 200);
  assert.deepEqual(kept(), ["UPDATE users SET locale = $2, locale_chosen = true WHERE id = $1"]);
});

test("dynamic update drops legacy columns the schema does not have yet", async () => {
  resetLimits();
  const state = initialState();
  const updates: Array<string> = [];
  const query = authed([], async (sql, params = []) => {
    if (sql.includes("INSERT INTO user_settings")) {return empty;}
    if (sql.startsWith("UPDATE user_settings")) {
      updates.push(sql);
      if (sql.includes("ai_access_mode")) {
        throw Object.assign(new Error('column "ai_access_mode" does not exist'), { code: "42703" });
      }
      applyUpdate(state, sql, params);
      return empty;
    }
    if (sql.includes("FROM user_settings s JOIN users")) {return { rows: [settingsRow(state)], rowCount: 1 };}
    return empty;
  });

  const res = await handle(patch({ aiAccessMode: "BYPASS", notifyDeadline: false }), env(), deps(query));
  assert.equal(res.status, 200);
  assert.equal(updates.length, 2);
  assert.match(updates[0], /ai_access_mode/);
  assert.doesNotMatch(updates[1], /ai_access_mode/);
  assert.match(updates[1], /notify_deadline = \$\d+/);
  assert.equal(state.notify_deadline, false);

  resetLimits();
  const legacyState = initialState();
  const legacyUpdates: Array<string> = [];
  const legacyQuery = authed([], async (sql, params = []) => {
    if (sql.includes("INSERT INTO user_settings")) {return empty;}
    if (sql.startsWith("UPDATE user_settings")) {
      legacyUpdates.push(sql);
      if (sql.includes("notify_application_stage")) {
        throw Object.assign(new Error('column "notify_application_stage" does not exist'), { code: "42703" });
      }
      applyUpdate(legacyState, sql, params);
      return empty;
    }
    if (sql.includes("FROM user_settings s JOIN users")) {return { rows: [settingsRow(legacyState)], rowCount: 1 };}
    return empty;
  });

  const legacyRes = await handle(patch({ notifyApplicationStage: false, notifyDeadline: false }), env(), deps(legacyQuery));
  assert.equal(legacyRes.status, 200);
  assert.equal(legacyUpdates.length, 2);
  assert.doesNotMatch(legacyUpdates[1], /notify_application_stage/);
  assert.match(legacyUpdates[1], /notify_deadline = \$\d+/);
  assert.equal(legacyState.notify_deadline, false);
});