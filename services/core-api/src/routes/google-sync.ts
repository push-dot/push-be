import { strictObject } from "../body.ts";
import { classifyNewMessages } from "../mail-classification.ts";
import { query } from "../db.ts";
import { HttpError, data } from "../http.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { routerCheck, requireConnection, providerError, accessTokenFor, SCOPE_CALENDAR, gmailBeta, SCOPE_GMAIL, putIntegration } from "./google-client.ts";
import type { Row } from "./google-client.ts";
import { persistSync } from "./google-store.ts";
import type { MessageMeta, GoogleEvent } from "./google-store.ts";
import { listEvents } from "./google-calendar.ts";
import type { EventList } from "./google-calendar.ts";
import { listMessageIds, getMessage } from "./google-mail.ts";
import type { MessageList } from "./google-mail.ts";
import { errorForLog } from "../error-log.ts";

const GMAIL_FETCH_CONCURRENCY = 10;
const GMAIL_PAGE_SIZE = 25;
// Keeps one sync call under the Workers per-invocation subrequest limit, with room for other calls.
const SYNC_SUBREQUEST_BUDGET = 40;


/** Runs `task` over `items`, at most `size` at a time, keeping input order. */
const inBatches = async <T, R>(items: Array<T>, size: number, task: (item: T) => Promise<R>): Promise<Array<R>> => {
  const out: Array<R> = [];
  for (let i = 0; i < items.length; i += size) {out.push(...await Promise.all(items.slice(i, i + size).map(task)));}
  return out;
};

const operationDto = (op: Row) => ({
  id: op.id, type: "GOOGLE_SYNC", applicationId: null, status: op.status, progress: null,
  result: op.result ?? null, error: op.error ?? null, inputRequest: null, createdAt: op.created_at, updatedAt: op.updated_at,
});

const syncPageToken = async (ctx: Ctx): Promise<string> => {
  const raw = await ctx.request.text();
  if (!raw) {return "";}
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new HttpError(400, "VALIDATION_ERROR", "invalid request body"); }
  return String(strictObject(parsed, { gmailPageToken: { kind: "str" } }).values.gmailPageToken ?? "");
};

export const googleSync = async (ctx: Ctx): Promise<Response> => {
  routerCheck(ctx);
  const continuation = await syncPageToken(ctx);
  const gi = await requireConnection(ctx);
  const now = ts(ctx.now);
  const op = { id: crypto.randomUUID(), status: "RUNNING", created_at: now, updated_at: now };
  await query(ctx.deps.query,
    "INSERT INTO operations (id, user_id, type, application_id, status, progress, result, error, input_request, pending_payload, created_at, updated_at) VALUES ($1,$2,'GOOGLE_SYNC',NULL,'RUNNING',NULL,NULL,NULL,NULL,NULL,$3,$3) ON CONFLICT (id) DO NOTHING",
    [op.id, ctx.user.id, now]);
  const fail = async (code: string, message: string): Promise<never> => {
    try {
      await query(ctx.deps.query, "UPDATE operations SET status = 'FAILED', error = $2::jsonb, updated_at = $3 WHERE id = $1",
        [op.id, JSON.stringify({ code, message, retryable: true }), ts(ctx.now)]);
    } catch (error) {
      console.error(`sync operation not marked failed: ${errorForLog(error)}`);
    }
    throw providerError(message);
  };
  let token = "";
  let spent = 0;
  try {
    const access = await accessTokenFor(ctx, gi);
    token = access.token;
    if (access.refreshed) {spent += 1;}
  } catch (error) {
    await fail(error instanceof HttpError && error.code === "NEEDS_REAUTH" ? "NEEDS_REAUTH" : "PROVIDER_ERROR",
      "google access token unavailable");
  }
  const messages: Array<MessageMeta> = [];
  const events: Array<GoogleEvent> = [];
  let historyId = (gi.gmail_history_id === null || gi.gmail_history_id === undefined) ? null : String(gi.gmail_history_id);
  let wholeCalendar = false;
  let gmailPageToken = "";
  let calendarName = "";
  // A continuation call only pages Gmail; the first call of the session already synced the calendar.
  if (!continuation && gi.scopes.includes(SCOPE_CALENDAR)) {
    let pageToken = "";
    for (let pages = 0; pages < 10 && !wholeCalendar; pages += 1) {
      let listed: EventList = { events: [], page: "", calendarName: "" };
      try {
        spent += 1;
        listed = await listEvents(ctx, token, pageToken);
      } catch { await fail("PROVIDER_ERROR", "calendar event list failed"); }
      events.push(...listed.events);
      calendarName = listed.calendarName || calendarName;
      pageToken = listed.page;
      wholeCalendar = !pageToken;
    }
  }
  if (gmailBeta(ctx) && gi.scopes.includes(SCOPE_GMAIL)) {
    gmailPageToken = continuation;
    do {
      let listed: MessageList = { ids: [], next: "", history: "" };
      try {
        listed = await listMessageIds(ctx, token, gmailPageToken, Math.min(GMAIL_PAGE_SIZE, SYNC_SUBREQUEST_BUDGET - spent - 1));
      } catch { await fail("PROVIDER_ERROR", "gmail message list failed"); }
      spent += 1 + listed.ids.length;
      try { messages.push(...await inBatches(listed.ids, GMAIL_FETCH_CONCURRENCY, (id) => getMessage(ctx, token, id))); } catch {
        await fail("PROVIDER_ERROR", "gmail message fetch failed");
      }
      if (listed.history && listed.history !== "0") {historyId = listed.history;}
      gmailPageToken = listed.next;
    } while (gmailPageToken && SYNC_SUBREQUEST_BUDGET - spent >= 2);
  }
  type SyncValue = {
    messages: number;
    events: number;
    lastSyncedAt: string | null;
    classified?: number;
    hasMore?: boolean;
    gmailPageToken?: string;
  };
  type SyncResult = { kind: string; value: SyncValue };
  let result: SyncResult = {
    kind: "GOOGLE_SYNC",
    value: { messages: 0, events: 0, lastSyncedAt: now },
  };
  try {
    await persistSync(ctx, messages, events, now, wholeCalendar);
    let classified = 0;
    if (gmailBeta(ctx) && gi.scopes.includes(SCOPE_GMAIL) && messages.length > 0
      && spent < SYNC_SUBREQUEST_BUDGET && (ctx.env.AI_ORIGIN || "").trim()) {
      spent += 1;
      try {
        classified = await classifyNewMessages(ctx, messages.map((m) => m.id));
      } catch (error) {
        console.error(`new mail not classified: ${errorForLog(error)}`);
      }
    }
    const value: SyncValue = { messages: messages.length, events: events.length, lastSyncedAt: now };
    if (classified > 0) {value.classified = classified;}
    if (gmailPageToken) {Object.assign(value, { hasMore: true, gmailPageToken });}
    result = { kind: "GOOGLE_SYNC", value };
    await putIntegration(ctx, { ...gi, gmail_history_id: historyId, calendar_sync_token: null, last_synced_at: now, updated_at: now });
    if (calendarName) {
      await query(ctx.deps.query, "UPDATE google_integrations SET calendar_name = $2 WHERE user_id = $1", [ctx.user.id, calendarName]);
    }
    await query(ctx.deps.query, "UPDATE operations SET status = 'SUCCEEDED', result = $2::jsonb, updated_at = $3 WHERE id = $1",
      [op.id, JSON.stringify(result), now]);
  } catch {
    await fail("INTERNAL", "google sync persistence failed");
  }
  return data(202, operationDto({ ...op, status: "SUCCEEDED", result, updated_at: now }), ctx.rid);
};
