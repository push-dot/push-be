import { outside } from "../outside.ts";
import { maskResidentNumbers } from "../../../../packages/contracts/src/resident-number.ts";
import { auditActorFromRequest, recordAuditEvent } from "../audit.ts";
import { parseTimeField, strictBody, strictObject } from "../body.ts";
import { masterKey, verifyPkce } from "../crypto.ts";
import { classifyNewMessages } from "../mail-classification.ts";
import { one, query } from "../db.ts";
import { callbackOrigin } from "../oauth-origin.ts";
import { endOlderGoogle, revokeGoogle } from "../oauth-revocations.ts";
import { InvalidGrant, tokenRequest } from "../google-oauth.ts";
import type { Tokens } from "../google-oauth.ts";
import type { Query, QueryResult } from "../db.ts";
import { HttpError, data, fieldError, noContent, parseUuid, randomToken, withTrace } from "../http.ts";
import { listPage, pageOf, ts } from "../page.ts";
import { formatJsonTimestamp, pyJson } from "../time.ts";
import { cipher, open, seal } from "../token-seal.ts";
import { termsApply } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { consentStatus, requireConnectionConsent, withdrawConnectionConsent } from "./connection-consents.ts";

const PURPOSE = "google";
const SCOPE_GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
const SCOPE_CALENDAR = "https://www.googleapis.com/auth/calendar.events.owned";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const APP_CALLBACK = "push://integrations/google/callback";
const WEB_CALLBACK = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/integrations\/google\/callback$/;
const STATE_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
const GMAIL_FETCH_CONCURRENCY = 10;
const GMAIL_PAGE_SIZE = 25;
// Keeps one sync call under the Workers per-invocation subrequest limit, with room for other calls.
const SYNC_SUBREQUEST_BUDGET = 40;
/** The only part of a Google calendar that is kept. The Bot names the same days (AI: tools.py GOOGLE_DAYS_BACK/AHEAD). */
const CALENDAR_DAYS_BACK = 30;
const CALENDAR_DAYS_AHEAD = 180;
const GI_COLS = "user_id, encode(access_ciphertext, 'base64') AS access_ciphertext, encode(access_nonce, 'base64') AS access_nonce, encode(refresh_ciphertext, 'base64') AS refresh_ciphertext, encode(refresh_nonce, 'base64') AS refresh_nonce, scopes, token_expires_at, gmail_history_id, calendar_sync_token, last_synced_at, needs_reauth, created_at, updated_at";
const GM_COLS = "id, user_id, external_id, thread_id, application_id, sender, subject, snippet, received_at, created_at";
// Search adds the classification columns. Plain list reads keep their old shape and SQL.
const GM_SEARCH_COLS = "id, user_id, external_id, thread_id, application_id, sender, subject, snippet, received_at, mail_category, classified_at, created_at";
const EVENT_COLS = "id, user_id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, created_at, updated_at";

type Row = QueryResult["rows"][number];
type NewIntegration = {
  access_ciphertext: string; access_nonce: string; refresh_ciphertext: string | null; refresh_nonce: string | null; scopes: Array<string>;
  token_expires_at: string | null; gmail_history_id: string | null; calendar_sync_token: string | null; last_synced_at: string | null;
  needs_reauth?: boolean;
  created_at: string | null; updated_at: string | null;
};
type MessageList = { ids: Array<string>; next: string; history: string };
type EventList = { events: Array<GoogleEvent>; page: string; calendarName: string };
type Integration = Row & { scopes: Array<string> };
type MessageMeta = { id: string; threadId: string; sender: string; subject: string; snippet: string; receivedAt: string | null };
type GoogleEvent = { id: string; status: string; summary: string; timeZone: string; startsAt: string; endsAt: string };

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const objectOf = (value: unknown): Row => (isRow(value) ? value : {});
const rowList = (value: unknown): Array<Row> => (Array.isArray(value) ? value.filter(isRow) : []);

export { InvalidGrant };

const notConfigured = (message: string): HttpError => new HttpError(503, "NOT_CONFIGURED", message);
const unauthenticated = (message: string): HttpError => new HttpError(401, "UNAUTHENTICATED", message);
const providerError = (message: string): HttpError => new HttpError(502, "PROVIDER_ERROR", message);
const integrationRequired = (): HttpError => new HttpError(409, "INTEGRATION_REQUIRED", "google account is not connected");
const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");
const appRedirect = (base: string, params: Record<string, string>, rid: string): Response =>
  new Response(null, { status: 302, headers: { location: `${base}?${new URLSearchParams(params)}`, "x-request-id": rid } });

const configured = (ctx: Ctx): boolean => Boolean(ctx.env.GOOGLE_CLIENT_ID && ctx.env.GOOGLE_CLIENT_SECRET);
// Off unless the environment turns it on: production waits for the privacy policy that covers it.
const connectable = (ctx: Ctx): boolean => configured(ctx) && ctx.env.GOOGLE_CALENDAR_ENABLED === "true" && termsApply(ctx);
// Turn on only after the agreement text and the privacy policy name Gmail again.
const gmailBeta = (ctx: Ctx): boolean => ctx.env.GOOGLE_GMAIL_BETA_ENABLED === "true";
const http = (ctx: Ctx): typeof fetch => withTrace(ctx.traceId ?? ctx.rid, outside(ctx.deps.fetch ?? fetch, "google"));
const addMs = (ctx: Ctx, ms: number): string => formatJsonTimestamp(new Date(ctx.now.getTime() + ms));

const routerCheck = (ctx: Ctx): void => {
  if (!configured(ctx)) {throw notConfigured("google integration is not configured");}
};

const loadIntegration = async (ctx: Ctx): Promise<Integration | null> => {
  const row = await one(ctx.deps.query, `SELECT ${GI_COLS} FROM google_integrations WHERE user_id = $1`, [ctx.user.id]);
  if (!row) {return null;}
  return { ...row, scopes: Array.isArray(row.scopes) ? row.scopes.map(String) : [] };
};

const putIntegration = async (ctx: Ctx, gi: Row): Promise<void> => {
  await query(ctx.deps.query,
    "INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce, scopes, token_expires_at, gmail_history_id, calendar_sync_token, last_synced_at, created_at, updated_at, needs_reauth) VALUES ($1, decode($2, 'base64'), decode($3, 'base64'), decode($4, 'base64'), decode($5, 'base64'), $6::jsonb, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (user_id) DO UPDATE SET access_ciphertext = decode($2, 'base64'), access_nonce = decode($3, 'base64'), refresh_ciphertext = decode($4, 'base64'), refresh_nonce = decode($5, 'base64'), scopes = $6::jsonb, token_expires_at = $7, gmail_history_id = $8, calendar_sync_token = $9, last_synced_at = $10, updated_at = $12, needs_reauth = EXCLUDED.needs_reauth",
    [ctx.user.id, gi.access_ciphertext, gi.access_nonce, gi.refresh_ciphertext ?? null, gi.refresh_nonce ?? null,
      JSON.stringify(gi.scopes ?? []), (gi.token_expires_at === null || gi.token_expires_at === undefined) ? null : ts(gi.token_expires_at), gi.gmail_history_id ?? null,
      gi.calendar_sync_token ?? null, (gi.last_synced_at === null || gi.last_synced_at === undefined) ? null : ts(gi.last_synced_at), ts(gi.created_at), ts(gi.updated_at), gi.needs_reauth === true]);
};

const statusOf = (ctx: Ctx, gi: Integration | null) => {
  const beta = gmailBeta(ctx);
  if (!gi) {
    return { enabled: connectable(ctx), connected: false, scopes: [], gmailStatus: beta ? "DISCONNECTED" : "DISABLED", calendarStatus: "DISCONNECTED", lastSyncedAt: null };
  }
  const needsReauth = gi.needs_reauth === true || gi.needs_reauth === "t";
  if (needsReauth) {
    return {
      enabled: connectable(ctx),
      connected: false,
      scopes: gi.scopes,
      gmailStatus: "NEEDS_REAUTH",
      calendarStatus: "NEEDS_REAUTH",
      needsReauth: true,
      lastSyncedAt: ts(gi.last_synced_at),
    };
  }
  return {
    enabled: connectable(ctx),
    connected: true,
    scopes: gi.scopes,
    gmailStatus: beta ? (gi.scopes.includes(SCOPE_GMAIL) ? "CONNECTED" : "DISCONNECTED") : "DISABLED",
    calendarStatus: gi.scopes.includes(SCOPE_CALENDAR) ? "CONNECTED" : "DISCONNECTED",
    lastSyncedAt: ts(gi.last_synced_at),
  };
};

type MessageDto = {
  id: string;
  threadId: string;
  applicationId: string | null;
  sender: string;
  subject: string;
  snippet: string;
  receivedAt: string | null;
  createdAt: string | null;
  mailCategory?: string | null;
  classifiedAt?: string | null;
};

const messageDto = (row: Row): MessageDto => {
  const dto: MessageDto = {
    id: String(row.id),
    threadId: String(row.thread_id ?? ""),
    applicationId: (row.application_id === null || row.application_id === undefined) ? null : String(row.application_id),
    sender: String(row.sender ?? ""),
    subject: String(row.subject ?? ""),
    snippet: String(row.snippet ?? ""),
    receivedAt: ts(row.received_at),
    createdAt: ts(row.created_at),
  };
  // Only search reads select these columns; the old list/link shape stays unchanged.
  if ("mail_category" in row) {
    dto.mailCategory = (row.mail_category === null || row.mail_category === undefined) ? null : String(row.mail_category);
  }
  if ("classified_at" in row) {dto.classifiedAt = ts(row.classified_at);}
  return dto;
};

const eventDto = (row: Row) => ({
  id: String(row.id),
  revision: Number(row.revision),
  applicationId: (row.application_id === null || row.application_id === undefined) ? null : String(row.application_id),
  type: String(row.type),
  title: String(row.title ?? ""),
  startsAt: ts(row.starts_at),
  endsAt: ts(row.ends_at),
  timeZone: String(row.time_zone ?? "UTC"),
  source: String(row.source ?? "LOCAL"),
  externalId: (row.external_id === null || row.external_id === undefined) ? null : String(row.external_id),
  notes: String(row.notes ?? ""),
  createdAt: ts(row.created_at),
  updatedAt: ts(row.updated_at),
});


const requireConnection = async (ctx: Ctx): Promise<Integration> => {
  const gi = await loadIntegration(ctx);
  if (!gi) {throw integrationRequired();}
  await requireConnectionConsent(ctx, "calendar");
  return gi;
};

const accessTokenFor = async (ctx: Ctx, gi: Integration): Promise<{ token: string; refreshed: boolean }> => {
  const key = await masterKey(String(ctx.env.TOKEN_ENCRYPTION_KEY || ""));
  const token = await open(key, gi.access_ciphertext, gi.access_nonce, ctx.user.id, PURPOSE);
  const expires = (gi.token_expires_at === null || gi.token_expires_at === undefined) ? null : Date.parse(String(ts(gi.token_expires_at)));
  if (expires === null || ctx.now.getTime() <= expires - 60_000 || !gi.refresh_ciphertext) {return { token, refreshed: false };}
  const refresh = await open(key, gi.refresh_ciphertext, gi.refresh_nonce, ctx.user.id, PURPOSE);
  let fresh: Tokens;
  try {
    fresh = await tokenRequest(ctx, {
      client_id: String(ctx.env.GOOGLE_CLIENT_ID), client_secret: String(ctx.env.GOOGLE_CLIENT_SECRET),
      refresh_token: refresh, grant_type: "refresh_token",
    });
  } catch (error) {
    if (!(error instanceof InvalidGrant)) {throw error;}
    gi.needs_reauth = true;
    await query(ctx.deps.query, "UPDATE google_integrations SET needs_reauth = true, updated_at = $2 WHERE user_id = $1", [ctx.user.id, ts(ctx.now)]);
    throw new HttpError(409, "NEEDS_REAUTH", "google authorization expired");
  }
  gi.needs_reauth = false;
  const sealed = await seal(key, fresh.accessToken, ctx.user.id, PURPOSE);
  gi.access_ciphertext = sealed.ct;
  gi.access_nonce = sealed.nonce;
  if (fresh.expiresIn > 0) {gi.token_expires_at = addMs(ctx, fresh.expiresIn * 1000);}
  await putIntegration(ctx, gi);
  return { token: fresh.accessToken, refreshed: true };
};

/** Calendar webhook/watch setup needs the same user token the sync uses. */
export const googleAccessToken = async (ctx: Ctx): Promise<string> => {
  routerCheck(ctx);
  const gi = await requireConnection(ctx);
  return (await accessTokenFor(ctx, gi)).token;
};

const getJson = async (ctx: Ctx, token: string, url: string): Promise<{ status: number; body: Row }> => {
  const res = await http(ctx)(url, { headers: { authorization: "Bearer " + token } });
  return { status: res.status, body: objectOf(await res.json().catch(() => ({}))) };
};

const listMessageIds = async (ctx: Ctx, token: string, pageToken: string, size: number): Promise<MessageList> => {
  let url = "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=" + size;
  if (pageToken) {url += "&pageToken=" + encodeURIComponent(pageToken);}
  const { status, body } = await getJson(ctx, token, url);
  if (status !== 200) {throw new Error(`gmail list failed: status ${status}`);}
  const messages = rowList(body.messages);
  return { ids: messages.map((m) => String(m.id)), next: String(body.nextPageToken ?? ""), history: String(body.historyId ?? "") };
};

const getMessage = async (ctx: Ctx, token: string, id: string): Promise<MessageMeta> => {
  const url = "https://gmail.googleapis.com/gmail/v1/users/me/messages/" + encodeURIComponent(id)
    + "?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date";
  const { status, body } = await getJson(ctx, token, url);
  if (status !== 200) {throw new Error(`gmail get failed: status ${status}`);}
  const meta: MessageMeta = {
    id: String(body.id ?? ""), threadId: String(body.threadId ?? ""), sender: "", subject: "", snippet: String(body.snippet ?? ""), receivedAt: null,
  };
  for (const h of rowList(objectOf(body.payload).headers)) {
    const name = String(h.name ?? "").toLowerCase();
    if (name === "from") {meta.sender = String(h.value ?? "");}
    else if (name === "subject") {meta.subject = String(h.value ?? "");}
  }
  const internal = String(body.internalDate ?? "");
  if (/^[+-]?\d+$/.test(internal.trim())) {meta.receivedAt = formatJsonTimestamp(new Date(Number(internal)));}
  return meta;
};

const googleTime = (dateTime: string, date: string): string => {
  if (dateTime) {
    try { return parseTimeField(dateTime, "dateTime"); } catch { /* fall through */ }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    try { return parseTimeField(date, "date"); } catch { /* fall through */ }
  }
  return formatJsonTimestamp(new Date(0));
};

/** Every sync reads the whole window: a sync token would never report an event that only moved into it with time. */
const listEvents = async (ctx: Ctx, token: string, pageToken: string): Promise<EventList> => {
  const day = (days: number): string => encodeURIComponent(new Date(ctx.now.getTime() + days * 86_400_000).toISOString());
  let url = "https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=2500&singleEvents=true"
    + `&timeMin=${day(-CALENDAR_DAYS_BACK)}&timeMax=${day(CALENDAR_DAYS_AHEAD)}`;
  if (pageToken) {url += "&pageToken=" + encodeURIComponent(pageToken);}
  const { status, body } = await getJson(ctx, token, url);
  if (status !== 200) {throw new Error(`calendar list failed: status ${status}`);}
  const items = rowList(body.items);
  const events = items.map((it) => {
    const start = objectOf(it.start);
    const end = objectOf(it.end);
    return {
      id: String(it.id ?? ""), status: String(it.status ?? ""), summary: String(it.summary ?? ""),
      timeZone: String(start.timeZone ?? ""),
      startsAt: googleTime(String(start.dateTime ?? ""), String(start.date ?? "")),
      endsAt: googleTime(String(end.dateTime ?? ""), String(end.date ?? "")),
    };
  });
  return { events, page: String(body.nextPageToken ?? ""),
    calendarName: String(body.summary ?? "").trim().slice(0, 200) };
};


/** Runs `task` over `items`, at most `size` at a time, keeping input order. */
const inBatches = async <T, R>(items: Array<T>, size: number, task: (item: T) => Promise<R>): Promise<Array<R>> => {
  const out: Array<R> = [];
  for (let i = 0; i < items.length; i += size) {out.push(...await Promise.all(items.slice(i, i + size).map(task)));}
  return out;
};

/** Last occurrence wins, as the old one-row-at-a-time upserts did; one statement cannot touch a row twice. */
const lastById = <T extends { id: string }>(items: Array<T>): Array<T> => [...new Map(items.map((item) => [item.id, item])).values()];

const SYNC_SQL = `WITH msg AS (
    INSERT INTO google_messages (${GM_COLS})
    SELECT m.id, $1, m.external_id, m.thread_id, NULL, m.sender, m.subject, m.snippet, m.received_at, $2
    FROM jsonb_to_recordset($3::jsonb) AS m(id uuid, external_id text, thread_id text, sender text, subject text, snippet text, received_at timestamptz)
    ON CONFLICT (user_id, external_id) DO UPDATE SET thread_id = EXCLUDED.thread_id, sender = EXCLUDED.sender, subject = EXCLUDED.subject, snippet = EXCLUDED.snippet, received_at = EXCLUDED.received_at
  ), gone AS (
    DELETE FROM calendar_events WHERE $4::boolean AND user_id = $1 AND source = 'GOOGLE' AND updated_at < $2
      AND external_id NOT IN (SELECT e.external_id FROM jsonb_to_recordset($5::jsonb) AS e(external_id text))
  )
  INSERT INTO calendar_events (${EVENT_COLS})
  SELECT e.id, $1, 1, NULL, 'CUSTOM', e.title, e.starts_at, e.ends_at, e.time_zone, 'GOOGLE', e.external_id, '', $2, $2
  FROM jsonb_to_recordset($5::jsonb) AS e(id uuid, title text, starts_at timestamptz, ends_at timestamptz, time_zone text, external_id text)
  ON CONFLICT (user_id, external_id) WHERE external_id IS NOT NULL DO UPDATE SET title = EXCLUDED.title, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, time_zone = EXCLUDED.time_zone, notes = '',
    revision = calendar_events.revision + CASE WHEN (calendar_events.title, calendar_events.starts_at, calendar_events.ends_at, calendar_events.time_zone)
      IS DISTINCT FROM (EXCLUDED.title, EXCLUDED.starts_at, EXCLUDED.ends_at, EXCLUDED.time_zone) THEN 1 ELSE 0 END,
    updated_at = EXCLUDED.updated_at`;

/** Every synced message and event in one round trip instead of one per row. `whole`: stored Google events that are not in `events` go. */
const persistSync = async (ctx: Ctx, messages: Array<MessageMeta>, events: Array<GoogleEvent>, now: string | null, whole: boolean): Promise<void> => {
  const rows = lastById(messages).map((m) => ({
    id: crypto.randomUUID(), external_id: m.id, thread_id: m.threadId, sender: m.sender, subject: maskResidentNumbers(m.subject), snippet: maskResidentNumbers(m.snippet), received_at: m.receivedAt,
  }));
  const latest = lastById(events);
  const upserts = latest.filter((ev) => ev.status !== "cancelled").map((ev) => ({
    id: crypto.randomUUID(), title: maskResidentNumbers(ev.summary), starts_at: ev.startsAt, time_zone: ev.timeZone || "UTC", external_id: ev.id,
    ends_at: Date.parse(ev.endsAt) <= Date.parse(ev.startsAt) ? formatJsonTimestamp(new Date(Date.parse(ev.startsAt) + 3_600_000)) : ev.endsAt,
  }));
  await query(ctx.deps.query, SYNC_SQL, [ctx.user.id, now, JSON.stringify(rows), whole, JSON.stringify(upserts)]);
};

// Routes.

/** OFF: never asked for, or switched off. ENDED: there was a channel; it ran out or Google refused to renew it. */
const changeNotice = async (ctx: Ctx): Promise<"OFF" | "ON" | "ENDED"> => {
  if (ctx.env.GOOGLE_CALENDAR_WATCH_ENABLED !== "true" || !connectable(ctx)) {return "OFF";}
  const row = await one(ctx.deps.query,
    `SELECT max(COALESCE(expires_at, created_at + interval '7 days')) > $2::timestamptz AS live
       FROM google_calendar_channels WHERE user_id = $1`, [ctx.user.id, ctx.now.toISOString()]);
  if (row?.live === null || row?.live === undefined) {return "OFF";}
  return row.live === true || row.live === "t" ? "ON" : "ENDED";
};

export const googleStatus = async (ctx: Ctx): Promise<Response> =>
  data(200, {
    ...statusOf(ctx, await loadIntegration(ctx)),
    changeNotice: await changeNotice(ctx),
    ...await consentStatus(ctx, "calendar"),
  }, ctx.rid);

export const googleConnect = async (ctx: Ctx): Promise<Response> => {
  const { values } = await strictBody(ctx.request, {
    codeChallenge: { kind: "str", required: true },
    codeChallengeMethod: { kind: "str", required: true },
    redirectUri: { kind: "str", required: true },
  });
  routerCheck(ctx);
  if (!connectable(ctx)) {throw new HttpError(403, "FEATURE_DISABLED", "google calendar is not enabled");}
  await cipher(ctx);
  if (values.codeChallengeMethod !== "S256") {throw fieldError("codeChallengeMethod", "must be S256");}
  if (!values.codeChallenge) {throw fieldError("codeChallenge", "required");}
  const redirectUri = String(values.redirectUri);
  if (redirectUri !== APP_CALLBACK && !WEB_CALLBACK.test(redirectUri)) {throw fieldError("redirectUri", "not allowed");}
  await requireConnectionConsent(ctx, "calendar");
  const state = randomToken();
  const callbackUrl = callbackOrigin(ctx, "google") + "/api/v1/integrations/google/callback";
  const expiresAt = addMs(ctx, STATE_TTL_MS);
  await query(ctx.deps.query,
    "INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose) VALUES ($1,'google',$2,$3,$4,$5,$6,$7,'GOOGLE')",
    [state, values.codeChallenge, callbackUrl, redirectUri, expiresAt, ts(ctx.now), ctx.user.id]);
  const params = new URLSearchParams({
    client_id: String(ctx.env.GOOGLE_CLIENT_ID), redirect_uri: callbackUrl, response_type: "code", state,
    // D5: Gmail is asked for only while its beta flag is on (off in production until Google verification).
    scope: gmailBeta(ctx) ? SCOPE_GMAIL + " " + SCOPE_CALENDAR : SCOPE_CALENDAR, access_type: "offline", prompt: "consent",
  });
  return data(200, { authorizationUrl: AUTH_URL + "?" + params.toString(), state, expiresAt }, ctx.rid);
};

export const googleCallback = async (ctx: Ctx): Promise<Response> => {
  routerCheck(ctx);
  const key = await cipher(ctx);
  const state = ctx.url.searchParams.get("state") || "";
  const code = ctx.url.searchParams.get("code") || "";
  // One statement consumes the state, so two callbacks racing on it cannot both pass.
  const rec = await one(ctx.deps.query,
    "DELETE FROM oauth_states WHERE state = $1 RETURNING state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose", [state]);
  if (!rec) {throw unauthenticated("invalid state");}
  if (ctx.now.getTime() > Date.parse(String(ts(rec.expires_at))) || rec.purpose !== "GOOGLE" || (rec.user_id === null || rec.user_id === undefined)) {
    throw unauthenticated("state expired");
  }
  const appCallback = rec.final_uri ? String(rec.final_uri) : APP_CALLBACK;
  if (ctx.url.searchParams.get("error") || !code) {
    return appRedirect(appCallback, { status: "error", reason: "authorization_denied", state }, ctx.rid);
  }
  const userId = String(rec.user_id);
  let tokens: Tokens;
  try {
    tokens = await tokenRequest(ctx, {
      client_id: String(ctx.env.GOOGLE_CLIENT_ID), client_secret: String(ctx.env.GOOGLE_CLIENT_SECRET),
      code, redirect_uri: String(rec.redirect_uri), grant_type: "authorization_code",
    });
  } catch {
    return appRedirect(appCallback, { status: "error", reason: "exchange_failed", state }, ctx.rid);
  }
  const payload = pyJson({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, scope: tokens.scope, expiresIn: tokens.expiresIn });
  const sealed = await seal(key, payload, userId, PURPOSE);
  const integrationCode = randomToken();
  await query(ctx.deps.query,
    "INSERT INTO integration_codes (code, user_id, code_challenge, payload, expires_at, used_at, created_at) VALUES ($1,$2,$3,$4::jsonb,$5,NULL,$6)",
    [integrationCode, userId, rec.code_challenge, JSON.stringify({ ciphertext: sealed.ct, nonce: sealed.nonce }), addMs(ctx, CODE_TTL_MS), ts(ctx.now)]);
  return appRedirect(appCallback, { code: integrationCode, state }, ctx.rid);
};

export const googleComplete = async (ctx: Ctx): Promise<Response> => {
  const { values } = await strictBody(ctx.request, {
    integrationCode: { kind: "str", required: true },
    codeVerifier: { kind: "str", required: true },
  });
  routerCheck(ctx);
  const key = await cipher(ctx);
  const code = String(values.integrationCode);
  const rec = await one(ctx.deps.query,
    "SELECT code, user_id, code_challenge, payload, expires_at, used_at FROM integration_codes WHERE code = $1", [code]);
  if (!rec) {throw unauthenticated("invalid code");}
  if ((rec.used_at !== null && rec.used_at !== undefined) || ctx.now.getTime() > Date.parse(String(ts(rec.expires_at)))) {throw unauthenticated("code expired or already used");}
  if (String(rec.user_id) !== ctx.user.id) {throw unauthenticated("code belongs to a different account");}
  const verifier = String(values.codeVerifier);
  if (!verifier || !(await verifyPkce(verifier, String(rec.code_challenge)))) {throw unauthenticated("pkce verification failed");}
  let payload: Row;
  try {
    const bundle = objectOf(rec.payload);
    payload = objectOf(JSON.parse(await open(key, bundle.ciphertext, bundle.nonce, ctx.user.id, PURPOSE)));
  } catch {
    throw new HttpError(500, "INTERNAL", "internal error");
  }
  const now = ts(ctx.now);
  const access = await seal(key, String(payload.accessToken), ctx.user.id, PURPOSE);
  const gi: NewIntegration = {
    access_ciphertext: access.ct, access_nonce: access.nonce, refresh_ciphertext: null, refresh_nonce: null,
    scopes: String(payload.scope ?? "").split(/\s+/).filter(Boolean), token_expires_at: null,
    gmail_history_id: null, calendar_sync_token: null, last_synced_at: null, created_at: now, updated_at: now,
  };
  if (payload.expiresIn) {gi.token_expires_at = addMs(ctx, Number(payload.expiresIn) * 1000);}
  if (payload.refreshToken) {
    const refresh = await seal(key, String(payload.refreshToken), ctx.user.id, PURPOSE);
    gi.refresh_ciphertext = refresh.ct;
    gi.refresh_nonce = refresh.nonce;
  }
  const marked = await query(ctx.deps.query, "UPDATE integration_codes SET used_at = $2, payload = '{}'::jsonb WHERE code = $1 AND used_at IS NULL", [code, now]);
  if (!marked.rowCount) {throw unauthenticated("code expired or already used");}
  await putIntegration(ctx, gi);
  // The new connection may be another account; the next sync names it.
  await query(ctx.deps.query, "UPDATE google_integrations SET calendar_name = NULL WHERE user_id = $1", [ctx.user.id]);
  return googleStatus(ctx);
};

/** Ends channels at Google. One that stays there posts to a row that is gone, gets 401 and ends within 7 days. */
export const stopChannels = async (ctx: Ctx, token: string, channels: ReadonlyArray<Row>): Promise<void> => {
  for (const channel of channels) {
    try {
      const res = await http(ctx)("https://www.googleapis.com/calendar/v3/channels/stop", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ id: String(channel.channel_id), resourceId: String(channel.resource_id) }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {console.warn(`calendar channel not stopped: status ${res.status}`);}
    } catch {
      console.warn("calendar channel not stopped: no answer");
    }
  }
};

/** Before a disconnect or a deleted account takes the token and the rows. Best effort: never throws. */
export const stopCalendarWatches = async (ctx: Ctx): Promise<void> => {
  try {
    const channels = (await query(ctx.deps.query,
      "SELECT channel_id, resource_id FROM google_calendar_channels WHERE user_id = $1", [ctx.user.id])).rows;
    if (!channels.length || !configured(ctx)) {return;}
    const gi = await loadIntegration(ctx);
    if (gi) {await stopChannels(ctx, (await accessTokenFor(ctx, gi)).token, channels);}
  } catch {
    console.warn("calendar channels not stopped: no working token");
  }
};

export const googleDisconnect = async (ctx: Ctx): Promise<Response> => {
  const gi = await loadIntegration(ctx);
  if (!gi) {
    await query(ctx.deps.query, "DELETE FROM integration_codes WHERE user_id = $1", [ctx.user.id]);
    await withdrawConnectionConsent(ctx.deps.query, ctx.user.id, "calendar", ctx.now);
    return noContent(ctx.rid);
  }
  const sealed = gi.refresh_ciphertext && gi.refresh_nonce
    ? { ct: String(gi.refresh_ciphertext), nonce: String(gi.refresh_nonce) }
    : { ct: String(gi.access_ciphertext), nonce: String(gi.access_nonce) };
  await stopCalendarWatches(ctx);
  const revocationId = crypto.randomUUID();
  const work = async (q: Query): Promise<void> => {
    await query(q,
      "INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, attempts, next_attempt_at, created_at) VALUES ($1,$2,'google',decode($3,'base64'),decode($4,'base64'),0,$5,$6)",
      [revocationId, ctx.user.id, sealed.ct, sealed.nonce, addMs(ctx, 3_600_000), ts(ctx.now)]);
    await query(q,
      "WITH m AS (DELETE FROM google_messages WHERE user_id = $1), e AS (DELETE FROM calendar_events WHERE user_id = $1 AND source = 'GOOGLE') DELETE FROM google_integrations WHERE user_id = $1",
      [ctx.user.id]);
    await query(q, "DELETE FROM google_calendar_channels WHERE user_id = $1", [ctx.user.id]);
    await query(q, "DELETE FROM calendar_changes WHERE user_id = $1", [ctx.user.id]);
    await query(q, "DELETE FROM integration_codes WHERE user_id = $1", [ctx.user.id]);
    await withdrawConnectionConsent(q, ctx.user.id, "calendar", ctx.now);
  };
  await (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work);
  const drive = await one(ctx.deps.query,
    "SELECT 1 FROM google_drive_connections WHERE user_id = $1", [ctx.user.id]);
  if (!drive) {
    // This was the last Google connection: older waiting revocations become due now.
    await query(ctx.deps.query,
      "UPDATE oauth_revocations SET next_attempt_at = $3 WHERE user_id = $1 AND provider = 'google' AND id <> $2",
      [ctx.user.id, revocationId, ts(ctx.now)]);
    let token: string | null = null;
    try {
      const key = ctx.env.TOKEN_ENCRYPTION_KEY ? await masterKey(ctx.env.TOKEN_ENCRYPTION_KEY) : null;
      if (key) {token = await open(key, sealed.ct, sealed.nonce, ctx.user.id, PURPOSE);}
    } catch {
      token = null;
    }
    if (token !== null && await revokeGoogle(http(ctx), token)) {
      await query(ctx.deps.query, "DELETE FROM oauth_revocations WHERE id = $1", [revocationId]);
    }
    await endOlderGoogle({ ...ctx.deps, fetch: http(ctx) }, ctx.env, ctx.now, ctx.user.id, revocationId);
  }
  return noContent(ctx.rid);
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
    } catch { /* the error response matters more */ }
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
      } catch {
        // Classification is best effort: the next sync retries only rows still unclassified.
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

const queryUuid = (ctx: Ctx, name: string): string | null => {
  const raw = ctx.url.searchParams.get(name);
  if (!raw) {return null;}
  const id = parseUuid(raw);
  if (!id) {throw fieldError(name, "must be a UUID");}
  return id;
};

const queryTime = (ctx: Ctx, name: string): string | null => {
  const raw = ctx.url.searchParams.get(name);
  return raw ? parseTimeField(raw, name) : null;
};

export const googleMessages = async (ctx: Ctx): Promise<Response> => {
  routerCheck(ctx);
  if (!gmailBeta(ctx)) {throw new HttpError(403, "FEATURE_DISABLED", "gmail sync is not enabled");}
  const applicationId = queryUuid(ctx, "applicationId");
  const q = (ctx.url.searchParams.get("q") ?? "").trim();
  if (q.length > 200) {throw fieldError("q", "must be at most 200 characters");}
  const category = (ctx.url.searchParams.get("category") ?? "").trim().toUpperCase();
  if (category && !["RECRUITING", "INTERVIEW", "RESULT", "OTHER"].includes(category)) {
    throw fieldError("category", "must be RECRUITING, INTERVIEW, RESULT or OTHER");
  }
  const page = pageOf(ctx.url);
  await requireConnection(ctx);
  const where = ["user_id = $1"];
  const params: Array<unknown> = [ctx.user.id];
  if (applicationId) {
    params.push(applicationId);
    where.push(`application_id = $${params.length}`);
  }
  if (q) {
    params.push("%" + q.replaceAll(/[%_]/g, (ch) => `\\${ch}`) + "%");
    where.push(`(sender ILIKE $${params.length} OR subject ILIKE $${params.length} OR snippet ILIKE $${params.length})`);
  }
  if (category) {
    params.push(category);
    where.push(`mail_category = $${params.length}`);
  }
  return listPage(ctx.deps.query, ctx.rid, (q || category) ? GM_SEARCH_COLS : GM_COLS,
    "google_messages", where, params, page, messageDto);
};

const decodeBase64Url = (value: string): string => {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
};

const stripHtml = (html: string): string =>
  html.replaceAll(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replaceAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();

/** First text/plain part, else the first text/html part, of a Gmail payload. */
const messageText = (payload: Row): string => {
  const mime = String(payload.mimeType ?? "");
  const body = objectOf(payload.body);
  if (mime === "text/plain" && typeof body.data === "string") {
    return decodeBase64Url(body.data);
  }
  for (const part of rowList(payload.parts)) {
    const text = messageText(part);
    if (text) {return text;}
  }
  if (mime === "text/html" && typeof body.data === "string") {
    return stripHtml(decodeBase64Url(body.data));
  }
  return "";
};

const fetchMessageText = async (ctx: Ctx, token: string, externalId: string): Promise<string> => {
  const url = "https://gmail.googleapis.com/gmail/v1/users/me/messages/" + encodeURIComponent(externalId) + "?format=full";
  const { status, body } = await getJson(ctx, token, url);
  if (status !== 200) {return "";}
  return messageText(objectOf(body.payload)).slice(0, 100_000);
};

export const googleMessage = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  routerCheck(ctx);
  if (!gmailBeta(ctx)) {throw new HttpError(403, "FEATURE_DISABLED", "gmail sync is not enabled");}
  const id = parseUuid(idRaw);
  if (!id) {throw fieldError("id", "must be a UUID");}
  const gi = await requireConnection(ctx);
  const message = await one(ctx.deps.query, `SELECT ${GM_SEARCH_COLS} FROM google_messages WHERE id = $1 AND user_id = $2`, [id, ctx.user.id]);
  if (!message) {throw notFound();}
  let body = "";
  try {
    const access = await accessTokenFor(ctx, gi);
    body = await fetchMessageText(ctx, access.token, String(message.external_id));
  } catch {
    // The stored metadata still reads; a provider failure is not a reason to fail the tool.
  }
  return data(200, { ...messageDto(message), body, bodyAvailable: body !== "" }, ctx.rid);
};

export const googleEvents = async (ctx: Ctx): Promise<Response> => {
  routerCheck(ctx);
  const from = queryTime(ctx, "from");
  const to = queryTime(ctx, "to");
  const q = (ctx.url.searchParams.get("q") ?? "").trim();
  if (q.length > 200) {throw fieldError("q", "must be at most 200 characters");}
  const page = pageOf(ctx.url);
  await requireConnection(ctx);
  const where = ["user_id = $1"];
  const params: Array<unknown> = [ctx.user.id];
  for (const [value, clause] of [[from, "starts_at >="], [to, "starts_at <="]] as const) {
    if (value === null) {continue;}
    params.push(value);
    where.push(`${clause} $${params.length}`);
  }
  if (q) {
    params.push("%" + q.replaceAll(/[%_]/g, (ch) => `\\${ch}`) + "%");
    where.push(`title ILIKE $${params.length}`);
  }
  params.push("GOOGLE");
  where.push(`source = $${params.length}`);
  return listPage(ctx.deps.query, ctx.rid, EVENT_COLS, "calendar_events", where, params, page, eventDto);
};

/**
 * What fell out of the window goes, and so does everything of a user whose sync has not worked for 30 days:
 * each sync that works stamps updated_at on every event it keeps.
 */
export const purgeOldGoogleEvents = async (q: Query): Promise<number> => {
  const result = await q(`DELETE FROM calendar_events WHERE id IN (
    SELECT id FROM calendar_events WHERE source = 'GOOGLE'
      AND (ends_at < now() - make_interval(days => $1) OR updated_at < now() - interval '30 days') LIMIT 5000)`, [CALENDAR_DAYS_BACK]);
  return result.rowCount ?? 0;
};

const GOOGLE_EVENTS = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

export const googleCreateEvent = async (ctx: Ctx): Promise<Response> => {
  if (ctx.env.GOOGLE_CALENDAR_ENABLED !== "true" || !termsApply(ctx)) {
    throw new HttpError(403, "FEATURE_DISABLED", "google calendar is not enabled");
  }
  routerCheck(ctx);
  const { values } = await strictBody(ctx.request, {
    title: { kind: "str", required: true },
    startsAt: { kind: "str", required: true },
    endsAt: { kind: "str", required: true },
  });
  const title = String(values.title);
  if (title.length < 1 || title.length > 300) {throw fieldError("title", "must be 1 to 300 characters");}
  const startsAt = parseTimeField(String(values.startsAt), "startsAt");
  const endsAt = parseTimeField(String(values.endsAt), "endsAt");
  if (Date.parse(endsAt) <= Date.parse(startsAt)) {throw fieldError("endsAt", "must be after startsAt");}
  const gi = await requireConnection(ctx);
  if (!gi.scopes.includes(SCOPE_CALENDAR)) {throw integrationRequired();}
  const { token: accessToken } = await accessTokenFor(ctx, gi);
  const key = parseUuid(ctx.request.headers.get("idempotency-key") || "");
  const eventId = (key ?? crypto.randomUUID()).replaceAll("-", "").toLowerCase();
  const requested = {
    id: eventId,
    summary: title,
    start: { dateTime: startsAt },
    end: { dateTime: endsAt },
  };
  const res = await http(ctx)(GOOGLE_EVENTS, {
    method: "POST",
    headers: { authorization: "Bearer " + accessToken, "content-type": "application/json" },
    body: JSON.stringify(requested),
  });
  let body: Row;
  if (res.status === 409) {
    const existing = await getJson(ctx, accessToken, GOOGLE_EVENTS + "/" + eventId);
    if (existing.status !== 200) {throw providerError("calendar event was not added");}
    body = existing.body;
  } else if (res.status >= 200 && res.status < 300) {
    body = objectOf(await res.json().catch(() => ({})));
  } else {
    throw providerError("calendar event was not added");
  }
  const start = objectOf(body.start);
  const end = objectOf(body.end);
  const event: GoogleEvent = {
    id: String(body.id ?? eventId),
    status: String(body.status ?? "confirmed"),
    summary: String(body.summary ?? title),
    timeZone: String(start.timeZone ?? ""),
    startsAt: start.dateTime || start.date
      ? googleTime(String(start.dateTime ?? ""), String(start.date ?? ""))
      : startsAt,
    endsAt: end.dateTime || end.date
      ? googleTime(String(end.dateTime ?? ""), String(end.date ?? ""))
      : endsAt,
  };
  const now = ts(ctx.now);
  await persistSync(ctx, [], [event], now, false);
  const row = await one(ctx.deps.query,
    `SELECT ${EVENT_COLS} FROM calendar_events WHERE user_id = $1 AND source = 'GOOGLE' AND external_id = $2`,
    [ctx.user.id, event.id]);
  if (!row) {throw new HttpError(500, "INTERNAL", "internal error");}
  const actor = auditActorFromRequest(ctx.request, ctx.user.id);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "calendar.event.created",
    trigger: actor.kind === "bot_turn" ? "bot_turn" : "user",
    step: "googleCreateEvent",
    actor,
    targetId: String(row.id),
    args: { title, startsAt, endsAt },
  });
  return data(201, eventDto(row), ctx.rid);
};

export const googleLinkMessage = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = parseUuid(idRaw);
  const { values } = await strictBody(ctx.request, { applicationId: { kind: "uuid", required: true } });
  routerCheck(ctx);
  if (!id) {throw fieldError("id", "must be a UUID");}
  await requireConnection(ctx);
  const message = await one(ctx.deps.query, `SELECT ${GM_COLS} FROM google_messages WHERE id = $1 AND user_id = $2`, [id, ctx.user.id]);
  if (!message) {throw notFound();}
  const app = await one(ctx.deps.query, "SELECT id FROM applications WHERE id = $1 AND user_id = $2", [values.applicationId, ctx.user.id]);
  if (!app) {throw notFound();}
  const linked = await query(ctx.deps.query, "UPDATE google_messages SET application_id = $3 WHERE id = $1 AND user_id = $2", [id, ctx.user.id, values.applicationId]);
  if (!linked.rowCount) {throw new HttpError(500, "INTERNAL", "internal error");}
  return data(200, messageDto({ ...message, application_id: String(values.applicationId) }), ctx.rid);
};

export const isGoogleCallback = (method: string, path: string): boolean =>
  method === "GET" && path === "/api/v1/integrations/google/callback";

export const dispatchIntegrations = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  const base = "/api/v1/integrations/google";
  if (path === base && method === "GET") {return googleStatus(ctx);}
  if (path === base && method === "DELETE") {return googleDisconnect(ctx);}
  if (path === base + "/connect" && method === "POST") {return googleConnect(ctx);}
  if (isGoogleCallback(method, path)) {return googleCallback(ctx);}
  if (path === base + "/complete" && method === "POST") {return googleComplete(ctx);}
  if (path === base + "/sync" && method === "POST") {return googleSync(ctx);}
  if (path === base + "/messages" && method === "GET") {return googleMessages(ctx);}
  if (path === base + "/events" && method === "GET") {return googleEvents(ctx);}
  if (path === base + "/events" && method === "POST") {return googleCreateEvent(ctx);}
  const message = path.match(/^\/api\/v1\/integrations\/google\/messages\/([^/]+)$/);
  if (message && method === "GET") {return googleMessage(ctx, message[1]);}
  const link = path.match(/^\/api\/v1\/integrations\/google\/messages\/([^/]+)\/link$/);
  if (link && method === "POST") {return googleLinkMessage(ctx, link[1]);}
  return null;
};
