import { one, query } from "../db.ts";
import type { Row } from "../db.ts";
import { asJsonObject, isJsonObject } from "../json.ts";
import { HttpError } from "../http.ts";
import { errorForLog } from "../error-log.ts";
import { termsSql } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { classifyByRules } from "../mail-classification.ts";
import { ensureEventTriggers, eventServiceOf } from "./event-triggers.ts";
import type { EventService } from "./event-triggers.ts";
import { serviceConnected, serviceFeature, serviceState } from "./service-registry.ts";
import type { ServiceState } from "./service-registry.ts";
import { outside } from "../outside.ts";
import {
  consumeCheckBudget,
  enqueueRoutineTurn,
  insertWakeup,
  refundCheckBudget,
} from "./routine-turns.ts";
import { companyStays } from "./recruiting-shared.ts";

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EVENT_LOOKBACK_MS = DAY_MS;
const MAX_EVENT_BATCH = 20;

type EventCandidate = {
  eventKey: string;
  id: string;
  title: string;
  snippet: string;
  sender: string;
  service: EventService;
  eventType: string;
  at: string;
};

const eventKeyOf = (service: EventService, id: string): string =>
  `${service.toLowerCase()}:${id}`;

const firstFilter = (service: EventService, row: Row): boolean => {
  if (service === "GMAIL" || service === "EMAIL") {
    const verdict = classifyByRules({
      id: String(row.id), sender: String(row.sender ?? ""),
      subject: String(row.subject ?? ""), snippet: String(row.snippet ?? ""),
    });
    return verdict.category !== "OTHER" || !verdict.certain;
  }
  if (service === "GOOGLE_CALENDAR") {
    const state = String(row.resource_state ?? "");
    return state === "exists" || state === "update" || state === "not_exists";
  }
  return true;
};

const eventCandidates = async (
  ctx: Ctx,
  trigger: Row,
  since: Date,
): Promise<Array<EventCandidate>> => {
  const service = eventServiceOf(String(trigger.service));
  const eventType = String(trigger.event_type);
  const userId = String(trigger.user_id);
  const sinceIso = since.toISOString();
  const map = (rows: Array<Row>, make: (row: Row) => Omit<EventCandidate, "service" | "eventType">) =>
    rows.flatMap((row) => (firstFilter(service, row) ? [{ ...make(row), service, eventType }] : []));
  if (service === "INTERNAL" && eventType === "DEADLINE") {
    const kst = new Date(ctx.now.getTime() + KST_OFFSET_MS);
    const day = new Date(Date.parse(`${kst.toISOString().slice(0, 10)}T00:00:00Z`) + 3 * DAY_MS)
      .toISOString().slice(0, 10);
    const rows = await query(ctx.deps.query,
      `SELECT p.id, p.title FROM job_postings p
       WHERE p.closed_at IS NULL AND ${companyStays("p.company_id")} AND p.deadline = $2::date
         AND (EXISTS (SELECT 1 FROM bookmarks b WHERE b.posting_id = p.id AND b.user_id = $1)
           OR EXISTS (SELECT 1 FROM applications a JOIN jobs j ON j.id = a.job_id
                      WHERE j.source_posting_id = p.id AND a.user_id = $1
                        AND a.stage IN ('DISCOVERED', 'PREPARING', 'READY')))
       LIMIT ${MAX_EVENT_BATCH}`,
      [userId, day]);
    return map(rows.rows, (row) => ({
      eventKey: `deadline:${String(row.id)}:${day}`, id: String(row.id),
      title: String(row.title ?? ""), snippet: "", sender: "", at: day,
    }));
  }
  if (service === "INTERNAL" && eventType === "INTERVIEW") {
    const kst = new Date(ctx.now.getTime() + KST_OFFSET_MS);
    const start = new Date(Date.parse(`${kst.toISOString().slice(0, 10)}T00:00:00+09:00`) + DAY_MS);
    const end = new Date(start.getTime() + DAY_MS);
    const rows = await query(ctx.deps.query,
      `SELECT id, title, starts_at FROM calendar_events
       WHERE user_id = $1 AND type = 'INTERVIEW'
         AND starts_at >= $2 AND starts_at < $3 AND connection_consented(user_id, source) LIMIT ${MAX_EVENT_BATCH}`,
      [userId, start.toISOString(), end.toISOString()]);
    return map(rows.rows, (row) => ({
      eventKey: `interview:${String(row.id)}`, id: String(row.id),
      title: String(row.title ?? ""), snippet: String(row.starts_at ?? ""),
      sender: "", at: String(row.starts_at ?? ""),
    }));
  }
  if (service === "INTERNAL" && eventType === "APPLICATION_CHANGE") {
    const rows = await query(ctx.deps.query,
      `SELECT id, company, title, stage, updated_at FROM applications
       WHERE user_id = $1 AND updated_at > $2 ORDER BY updated_at LIMIT ${MAX_EVENT_BATCH}`,
      [userId, sinceIso]);
    return map(rows.rows, (row) => ({
      eventKey: `application:${String(row.id)}:${new Date(String(row.updated_at)).toISOString()}`,
      id: String(row.id), title: `${String(row.company ?? "")} ${String(row.title ?? "")}`.trim(),
      snippet: String(row.stage ?? ""), sender: "", at: String(row.updated_at ?? ""),
    }));
  }
  if (service === "GMAIL") {
    const rows = await query(ctx.deps.query,
      `SELECT id, external_id, sender, subject, snippet, received_at FROM google_messages
       WHERE user_id = $1 AND created_at > $2 ORDER BY received_at LIMIT ${MAX_EVENT_BATCH}`,
      [userId, sinceIso]);
    return map(rows.rows, (row) => ({
      eventKey: eventKeyOf(service, String(row.external_id ?? row.id)),
      id: String(row.external_id ?? row.id), title: String(row.subject ?? ""),
      snippet: String(row.snippet ?? ""), sender: String(row.sender ?? ""),
      at: String(row.received_at ?? ""),
    }));
  }
  if (service === "EMAIL") {
    const rows = await query(ctx.deps.query,
      `SELECT id, sender, sender_verified, subject, snippet, received_at FROM inbound_emails
       WHERE user_id = $1 AND created_at > $2 ORDER BY received_at LIMIT ${MAX_EVENT_BATCH}`,
      [userId, sinceIso]);
    return map(rows.rows, (row) => ({
      eventKey: eventKeyOf(service, String(row.id)), id: String(row.id),
      title: String(row.subject ?? ""), snippet: String(row.snippet ?? ""),
      sender: row.sender_verified === true ? String(row.sender ?? "") : "",
      at: String(row.received_at ?? ""),
    }));
  }
  if (service === "GOOGLE_CALENDAR") {
    const rows = await query(ctx.deps.query,
      `SELECT id, resource_state, received_at FROM calendar_changes
       WHERE user_id = $1 AND processed_at IS NULL AND received_at > $2
       ORDER BY received_at LIMIT ${MAX_EVENT_BATCH}`, [userId, sinceIso]);
    return map(rows.rows, (row) => ({
      eventKey: eventKeyOf(service, String(row.id)), id: String(row.id),
      title: `캘린더 변경: ${String(row.resource_state ?? "")}`,
      snippet: String(row.resource_state ?? ""), sender: "", at: String(row.received_at ?? ""),
    }));
  }
  if (service === "GOOGLE_DRIVE") {
    const rows = await query(ctx.deps.query,
      `SELECT id, file_name, external_id, created_at FROM sources
       WHERE user_id = $1 AND origin = 'GOOGLE_DRIVE' AND created_at > $2 AND connection_consented(user_id, origin)
       ORDER BY created_at LIMIT ${MAX_EVENT_BATCH}`, [userId, sinceIso]);
    return map(rows.rows, (row) => ({
      eventKey: eventKeyOf(service, String(row.external_id ?? row.id)),
      id: String(row.external_id ?? row.id), title: String(row.file_name ?? ""),
      snippet: "Drive 파일이 바뀌었어요", sender: "", at: String(row.created_at ?? ""),
    }));
  }
  return [];
};

type Decision = { wake: boolean; title: string; reason: string };

export const classifyEvents = async (
  ctx: Ctx,
  userId: string,
  candidates: ReadonlyArray<EventCandidate>,
): Promise<Map<string, Decision> | null> => {
  const origin = (ctx.env.AI_ORIGIN || "").trim().replace(/\/+$/, "");
  if (!origin || candidates.length === 0) {return null;}
  const headers = new Headers({
    "content-type": "application/json",
    "x-push-internal": "1",
    "x-request-id": ctx.rid,
  });
  const secret = (ctx.env.AI_SHARED_SECRET || "").trim();
  if (secret) {headers.set("x-push-ai-secret", secret);}
  let res: Response;
  try {
    res = await outside(ctx.deps.fetch ?? fetch, "classify")(origin + "/internal/events/classify", {
      method: "POST",
      headers,
      body: JSON.stringify({
        userId,
        events: candidates.map((c) => ({
          id: c.eventKey, service: c.service, eventType: c.eventType,
          title: c.title.slice(0, 300), snippet: c.snippet.slice(0, 500), sender: c.sender.slice(0, 320),
        })),
      }),
    });
  } catch (error) {
    console.error(`event classification failed: ${candidates.length} not decided, ${errorForLog(error)}`);
    return null;
  }
  if (!res.ok) {
    console.error(`event classification failed: ${candidates.length} not decided, status ${res.status}`);
    return null;
  }
  const body: unknown = await res.json().catch(() => null);
  if (!isJsonObject(body)) {
    console.error(`event classification failed: ${candidates.length} not decided, no JSON`);
    return null;
  }
  const payload = asJsonObject(body.data);
  const raw = asJsonObject(payload.decisions);
  const out = new Map<string, Decision>();
  for (const candidate of candidates) {
    const decision = raw[candidate.eventKey];
    if (!isJsonObject(decision)) {continue;}
    out.set(candidate.eventKey, {
      wake: decision.wake === true,
      title: typeof decision.title === "string" ? decision.title : candidate.title,
      reason: typeof decision.reason === "string" ? decision.reason : "",
    });
  }
  return out;
};

const eventPrompt = (
  service: EventService,
  eventType: string,
  wakes: ReadonlyArray<EventCandidate>,
  decisions: Map<string, Decision>,
): string => {
  const lines = wakes.map((c) => {
    const decision = decisions.get(c.eventKey);
    const title = decision?.title || c.title;
    const reason = decision?.reason ? ` (${decision.reason})` : "";
    return `- [${c.eventKey}] ${title}${reason}`;
  });
  return [
    "연결된 서비스에 새 변화가 있어요. 아래 데이터만 근거로 판단해요.",
    "사용자에게 지금 알릴 가치가 있으면 suggest 도구로 제안하고, 확인이 필요하면 offer_check를 써요.",
    "알릴 게 없으면 아무 도구도 부르지 말고 짧게 끝내요. 이 안내는 사용자에게 보이지 않아요.",
    "",
    `<data source="${service.toLowerCase()}_${eventType.toLowerCase()}">`,
    escape(lines.join("\n")),
    "</data>",
  ].join("\n");
};

const activeTriggers = async (ctx: Ctx): Promise<Array<Row>> => {
  const rows = await query(ctx.deps.query,
    `SELECT t.*, b.user_id, b.kind AS bot_kind, u.plan AS plan,
            c.id AS conversation_id
     FROM bot_event_triggers t
     JOIN bots b ON b.id = t.bot_id AND b.deleted_at IS NULL
     JOIN users u ON u.id = b.user_id AND u.deletion_requested_at IS NULL
     LEFT JOIN LATERAL (SELECT id FROM conversations WHERE bot_id = b.id ORDER BY created_at LIMIT 1) c ON true
     WHERE t.enabled AND ${termsSql(ctx.env, ctx.now, "b.user_id")}`, []);
  const states = new Map<string, ServiceState>();
  const toggles = new Map<string, boolean>();
  const active: Array<Row> = [];
  for (const row of rows.rows) {
    const service = eventServiceOf(String(row.service));
    if (service === "INTERNAL") {
      // Deadlines, interviews and application changes are user-level facts.
      // Only the Push Bot speaks for them; company bots use their own connections.
      if (String(row.bot_kind) === "push") {active.push(row);}
      continue;
    }
    // The SELECT above already left out the users terms 1.4 do not apply to.
    if (!serviceFeature(ctx.env, service, true)) {continue;}
    const userId = String(row.user_id);
    let state = states.get(userId);
    if (!state) {
      state = await serviceState(ctx, userId);
      states.set(userId, state);
    }
    if (!serviceConnected(ctx.env, service, state, true)) {continue;}
    const toggleKey = `${String(row.bot_id)}:${service}`;
    if (!toggles.has(toggleKey)) {
      const toggle = await one(ctx.deps.query,
        "SELECT enabled FROM bot_service_connections WHERE bot_id = $1 AND service = $2",
        [String(row.bot_id), service]);
      toggles.set(toggleKey, toggle ? toggle.enabled === true || toggle.enabled === "t" : true);
    }
    if (toggles.get(toggleKey)) {active.push(row);}
  }
  return active;
};

const markTrigger = async (ctx: Ctx, trigger: Row, at: Date): Promise<void> => {
  await query(ctx.deps.query,
    `UPDATE bot_event_triggers SET last_checked_at = $4, updated_at = $4
     WHERE bot_id = $1 AND service = $2 AND event_type = $3`,
    [String(trigger.bot_id), String(trigger.service), String(trigger.event_type), at.toISOString()]);
};

/** Items a check routine already took up in the last day. The user hears about each once, not from the routine and the event. */
const routineItems = async (ctx: Ctx, userId: string, now: Date): Promise<Array<string>> => {
  const rows = await query(ctx.deps.query,
    `SELECT DISTINCT jsonb_array_elements_text(payload->'items') AS item FROM bot_wakeups
     WHERE user_id = $1 AND source = 'routine' AND status IN ('QUEUED', 'RUNNING', 'DONE') AND created_at > $2`,
    [userId, new Date(now.getTime() - DAY_MS).toISOString()]);
  return rows.rows.map((row) => String(row.item));
};

const runTrigger = async (ctx: Ctx, trigger: Row, now: Date): Promise<boolean> => {
  const service = eventServiceOf(String(trigger.service));
  const eventType = String(trigger.event_type);
  const botId = String(trigger.bot_id);
  const userId = String(trigger.user_id);
  const conversationId = trigger.conversation_id ? String(trigger.conversation_id) : null;
  const since = trigger.last_checked_at
    ? new Date(String(trigger.last_checked_at))
    : new Date(now.getTime() - DEFAULT_EVENT_LOOKBACK_MS);
  const candidates = await eventCandidates(ctx, trigger, since);
  if (candidates.length === 0) {
    await markTrigger(ctx, trigger, now);
    return false;
  }
  const isExternal = service !== "INTERNAL";
  let decisions = new Map<string, Decision>();
  if (isExternal) {
    const allowed = await consumeCheckBudget(ctx.deps.query, userId, String(trigger.plan ?? "FREE"), now);
    if (!allowed) {return false;}
    const classified = await classifyEvents(ctx, userId, candidates);
    if (classified === null) {
      await refundCheckBudget(ctx.deps.query, userId, now);
      return false;
    }
    decisions = classified;
  }
  const wakeCandidates = candidates.filter((candidate) =>
    !isExternal || decisions.get(candidate.eventKey)?.wake === true);
  const receipts = await query(ctx.deps.query,
    `INSERT INTO bot_event_receipts (bot_id, service, event_key)
     SELECT $1, $2, key FROM unnest($3::text[]) AS key
     ON CONFLICT (bot_id, service, event_key) DO NOTHING
     RETURNING event_key`,
    [botId, service, candidates.map((c) => c.eventKey)]);
  const fresh = new Set(receipts.rows.map((row) => String(row.event_key)));
  if (service === "GOOGLE_CALENDAR") {
    await query(ctx.deps.query,
      "UPDATE calendar_changes SET processed_at = $2 WHERE id = ANY($1::uuid[])",
      [candidates.map((c) => c.id), now.toISOString()]);
  }
  await markTrigger(ctx, trigger, now);
  const told = isExternal ? [] : await routineItems(ctx, userId, now);
  const wakes = wakeCandidates.filter((candidate) => fresh.has(candidate.eventKey)
    && !told.some((item) => item === candidate.eventKey || item.startsWith(`${candidate.eventKey}:`)));
  if (wakes.length === 0 || !conversationId) {return false;}
  const slotKey = `${service}:${eventType}:${wakes[0].eventKey}`;
  const dedupeKey = `event:${botId}:${slotKey}`;
  const wakeupId = await insertWakeup(ctx, {
    routineId: null, userId, botId, dedupeKey, slotKey,
    scheduledFor: now, status: "QUEUED", reason: null,
    modelCalled: true, source: "event",
    payload: { service, eventType, events: wakes.map((c) => c.eventKey) },
  });
  if (!wakeupId) {return false;}
  const text = eventPrompt(service, eventType, wakes, decisions);
  try {
    const jobId = await enqueueRoutineTurn(ctx, {
      userId, botId, conversationId, text, idempotencyKey: dedupeKey,
      payload: { wakeupId, eventTrigger: { service, eventType } },
    });
    await query(ctx.deps.query,
      "UPDATE bot_wakeups SET job_id = $2, updated_at = $3 WHERE id = $1",
      [wakeupId, jobId, ctx.now.toISOString()]);
    return true;
  } catch (error) {
    const code = error instanceof HttpError ? error.code : "ENQUEUE_FAILED";
    await refundCheckBudget(ctx.deps.query, userId, now);
    await query(ctx.deps.query,
      "UPDATE bot_wakeups SET status = $2, reason = $3, model_called = false, updated_at = $4 WHERE id = $1",
      [wakeupId, code === "INSUFFICIENT_CREDITS" ? "SKIPPED" : "FAILED",
        code === "INSUFFICIENT_CREDITS" ? "credits" : code, ctx.now.toISOString()]);
    return false;
  }
};

const ensureMissingTriggers = async (ctx: Ctx): Promise<void> => {
  const rows = await query(ctx.deps.query,
    `SELECT b.id FROM bots b
     WHERE b.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM bot_event_triggers t WHERE t.bot_id = b.id)
       AND ${termsSql(ctx.env, ctx.now, "b.user_id")}
     LIMIT 500`, []);
  for (const row of rows.rows) {
    await ensureEventTriggers(ctx.deps.query, String(row.id));
  }
};

export const runEventTriggers = async (ctx: Ctx): Promise<number> => {
  const now = ctx.now;
  await ensureMissingTriggers(ctx);
  const triggers = await activeTriggers(ctx);
  let queued = 0;
  for (const trigger of triggers) {
    try {
      if (await runTrigger(ctx, trigger, now)) {queued += 1;}
    } catch (error) {
      console.error(JSON.stringify({
        eventTriggerError: `${String(trigger.service)}:${String(trigger.event_type)}`,
        message: errorForLog(error),
      }));
    }
  }
  return queued;
};

