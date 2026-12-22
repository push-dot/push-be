import { one, query } from "../db.ts";
import { HttpError, asBool, data, fieldError } from "../http.ts";
import { enqueueIngest } from "../jobs/ingest.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";

type Row = NonNullable<Awaited<ReturnType<typeof one>>>;

const PATH = "/api/v1/me/consents";
const TERMS_PATH = "/api/v1/me/consents/terms";
// The newest terms text, stored for sign-ups that send no version. A client may still send the previous one
// (1.1, in force until the 1.3 notice takes effect); every version is stored as sent, and the client decides when it is too old.
export const TERMS_VERSION = "1.3";
export const PREVIOUS_TERMS_VERSION = "1.1";
export const PREVIOUS_TERMS_UNTIL = new Date("2027-01-20T00:00:00+09:00");
export const termsValid = (version: string | null, now: Date): boolean =>
  version === TERMS_VERSION || (version === PREVIOUS_TERMS_VERSION && now < PREVIOUS_TERMS_UNTIL);
// The wording of the optional Bot 대화 기억 consent; a new wording is a new version.
export const CONVERSATION_MEMORY_VERSION = "1.0";
/** Matches push-bot `AI_TRANSFER_VERSION` when the client omits `aiTransferVersion`. */
export const AI_TRANSFER_VERSION = "1.0";
const REQUIRED = ["age14", "serviceTerms", "privacy"] as const;
const SELECT = "SELECT reference_data, updated_at, terms_version, age14_at, service_terms_at, privacy_at, marketing, marketing_at, ai_transfer_version, ai_transfer_at, conversation_memory, conversation_memory_at, conversation_memory_version FROM user_consents WHERE user_id = $1";
const MEMORY_UPSERT = "INSERT INTO user_consents (user_id, conversation_memory, conversation_memory_at, conversation_memory_version) "
  + "VALUES ($1, $2::boolean, $3::timestamptz, $4::text) ON CONFLICT (user_id) DO UPDATE SET "
  + "conversation_memory = EXCLUDED.conversation_memory, conversation_memory_at = EXCLUDED.conversation_memory_at, "
  + "conversation_memory_version = EXCLUDED.conversation_memory_version";
// After the consent row is off: the AI's insert holds that row FOR SHARE, so a turn saved meanwhile is gone too.
const MEMORY_CLEAR = "DELETE FROM conversation_memories WHERE user_id = $1";
const REFERENCE_UPSERT = "INSERT INTO user_consents (user_id, reference_data, updated_at) VALUES ($1,$2,$3) "
  + "ON CONFLICT (user_id) DO UPDATE SET reference_data = EXCLUDED.reference_data, updated_at = EXCLUDED.updated_at";
const AI_TRANSFER_GRANT = "INSERT INTO user_consents (user_id, ai_transfer_version, ai_transfer_at) VALUES ($1,$2,$3) "
  + "ON CONFLICT (user_id) DO UPDATE SET ai_transfer_version = EXCLUDED.ai_transfer_version, ai_transfer_at = EXCLUDED.ai_transfer_at";
const AI_TRANSFER_CLEAR = "INSERT INTO user_consents (user_id, ai_transfer_version, ai_transfer_at) VALUES ($1,NULL,NULL) "
  + "ON CONFLICT (user_id) DO UPDATE SET ai_transfer_version = NULL, ai_transfer_at = NULL";
const MARKETING_UPSERT = "INSERT INTO user_consents (user_id, reference_data, updated_at, marketing, marketing_at) "
  + "VALUES ($1::uuid, false, $2::timestamptz, $3::boolean, $2::timestamptz) "
  + "ON CONFLICT (user_id) DO UPDATE SET marketing = $3::boolean, marketing_at = $2::timestamptz";
const MARKETING_EVENT = "INSERT INTO marketing_consent_events (id, user_id, marketing, source, created_at) "
  + "VALUES ($1::uuid, $2::uuid, $3::boolean, $4::text, $5::timestamptz)";
// Every parameter is cast: $2 is both a VALUES column and a CASE branch, and without
// casts Postgres reports "inconsistent types deduced for parameter $2".
const TERMS_UPSERT = "INSERT INTO user_consents (user_id, reference_data, updated_at, terms_version, age14_at, service_terms_at, privacy_at, marketing, marketing_at) "
  + "VALUES ($1, false, $2::timestamptz, CASE WHEN $3::boolean THEN $4::text ELSE NULL END, CASE WHEN $3::boolean THEN $2::timestamptz ELSE NULL END, CASE WHEN $3::boolean THEN $2::timestamptz ELSE NULL END, CASE WHEN $3::boolean THEN $2::timestamptz ELSE NULL END, CASE WHEN $5::boolean THEN $6::boolean ELSE false END, CASE WHEN $5::boolean THEN $2::timestamptz ELSE NULL END) "
  + "ON CONFLICT (user_id) DO UPDATE SET terms_version = COALESCE(user_consents.terms_version, EXCLUDED.terms_version), "
  + "age14_at = COALESCE(user_consents.age14_at, EXCLUDED.age14_at), "
  + "service_terms_at = COALESCE(user_consents.service_terms_at, EXCLUDED.service_terms_at), "
  + "privacy_at = COALESCE(user_consents.privacy_at, EXCLUDED.privacy_at), "
  + "marketing = CASE WHEN $5::boolean THEN $6::boolean ELSE user_consents.marketing END, "
  + "marketing_at = CASE WHEN $5::boolean THEN $2::timestamptz ELSE user_consents.marketing_at END";
// A different terms_version is a new agreement. The previous row is the proof, so it is copied
// before the live row is overwritten. The same version stays on TERMS_UPSERT (COALESCE).
const REPLACE_TERMS = "WITH previous AS ("
  + "SELECT user_id, terms_version, age14_at, service_terms_at, privacy_at FROM user_consents "
  + "WHERE user_id = $1::uuid AND terms_version IS NOT NULL AND terms_version IS DISTINCT FROM $3::text), "
  + "archived AS ("
  + "INSERT INTO user_consent_history (id, user_id, terms_version, age14_at, service_terms_at, privacy_at, replaced_at) "
  + "SELECT $6::uuid, user_id, terms_version, age14_at, service_terms_at, privacy_at, $2::timestamptz FROM previous "
  + "RETURNING user_id) "
  + "UPDATE user_consents SET terms_version = $3::text, age14_at = $2::timestamptz, "
  + "service_terms_at = $2::timestamptz, privacy_at = $2::timestamptz, "
  + "marketing = CASE WHEN $4::boolean THEN $5::boolean ELSE user_consents.marketing END, "
  + "marketing_at = CASE WHEN $4::boolean THEN $2::timestamptz ELSE user_consents.marketing_at END "
  + "WHERE user_id = $1::uuid AND user_id IN (SELECT user_id FROM archived)";

const termsOf = (row: Row | null, now: Date) => {
  const version = row?.terms_version === null || row?.terms_version === undefined ? null : String(row.terms_version);
  return {
    version,
    age14At: ts(row?.age14_at),
    serviceTermsAt: ts(row?.service_terms_at),
    privacyAt: ts(row?.privacy_at),
    marketing: asBool(row?.marketing),
    marketingAt: ts(row?.marketing_at),
    termsValid: termsValid(version, now),
  };
};

const aiTransferOf = (row: Row | null) => ({
  version: row?.ai_transfer_version === null || row?.ai_transfer_version === undefined ? null : String(row.ai_transfer_version),
  at: ts(row?.ai_transfer_at),
});

const memoryOf = (row: Row | null) => ({
  enabled: asBool(row?.conversation_memory),
  version: row?.conversation_memory_version === null || row?.conversation_memory_version === undefined ? null : String(row.conversation_memory_version),
  at: ts(row?.conversation_memory_at),
});

const view = (referenceData: boolean, updatedAt: string | null, row: Row | null, now: Date) => ({
  referenceData,
  updatedAt,
  terms: termsOf(row, now),
  aiTransfer: aiTransferOf(row),
  conversationMemory: memoryOf(row),
});

const load = async (ctx: Ctx): Promise<Row | null> =>
  one(ctx.deps.query, SELECT, [ctx.user.id]);

const getConsents = async (ctx: Ctx): Promise<Response> => {
  const row = await load(ctx);
  if (!row) {return data(200, view(false, null, null, ctx.now), ctx.rid);}
  return data(200, view(asBool(row.reference_data), ts(row.updated_at), row, ctx.now), ctx.rid);
};

/** Scanned files uploaded before the AI transfer consent were kept unread; the new consent reads them. */
const readScansNow = async (ctx: Ctx): Promise<void> => {
  const { rows } = await query(ctx.deps.query,
    "SELECT id FROM sources WHERE user_id = $1 AND mime_type = 'application/pdf' AND text_quality = 'UNREADABLE' AND ocr_text IS NULL ORDER BY created_at DESC LIMIT 20",
    [ctx.user.id]);
  for (const row of rows) {await enqueueIngest(ctx, { sourceId: String(row.id) });}
};

const putConsents = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const referenceSet = "referenceData" in body;
  const aiSet = "aiTransfer" in body;
  const memorySet = "conversationMemory" in body;
  const marketingSet = "marketing" in body;
  if (!referenceSet && !aiSet && !memorySet && !marketingSet) {throw fieldError("referenceData", "must be a boolean");}
  if (referenceSet && typeof body.referenceData !== "boolean") {throw fieldError("referenceData", "must be a boolean");}
  if (aiSet && typeof body.aiTransfer !== "boolean") {throw fieldError("aiTransfer", "must be a boolean");}
  if (memorySet && typeof body.conversationMemory !== "boolean") {throw fieldError("conversationMemory", "must be a boolean");}
  if (marketingSet && typeof body.marketing !== "boolean") {throw fieldError("marketing", "must be a boolean");}
  const aiVersion = body.aiTransferVersion;
  if (aiVersion !== undefined && (typeof aiVersion !== "string" || aiVersion.length < 1 || aiVersion.length > 64)) {
    throw fieldError("aiTransferVersion", "must be 1-64 characters");
  }
  // An older app sends only referenceData: true for the AI overseas transfer, so it still grants it.
  const grantAi = aiSet ? body.aiTransfer === true : body.referenceData === true;
  if (aiVersion !== undefined && !grantAi) {throw fieldError("aiTransferVersion", "send it only with aiTransfer true");}
  const now = ctx.now.toISOString();
  if (referenceSet) {
    await query(ctx.deps.query, REFERENCE_UPSERT, [ctx.user.id, body.referenceData, now]);
    if (!body.referenceData) {
      await query(ctx.deps.query, "DELETE FROM reference_samples WHERE source_user_id = $1", [ctx.user.id]);
    }
  }
  if (grantAi) {
    const before = await load(ctx);
    await query(ctx.deps.query, AI_TRANSFER_GRANT, [ctx.user.id, typeof aiVersion === "string" ? aiVersion : AI_TRANSFER_VERSION, now]);
    if (!ts(before?.ai_transfer_at)) {await readScansNow(ctx);}
  } else if (aiSet) {
    await query(ctx.deps.query, AI_TRANSFER_CLEAR, [ctx.user.id]);
  }
  if (typeof body.conversationMemory === "boolean") {
    await query(ctx.deps.query, MEMORY_UPSERT, [ctx.user.id, body.conversationMemory, now, CONVERSATION_MEMORY_VERSION]);
    if (!body.conversationMemory) {await query(ctx.deps.query, MEMORY_CLEAR, [ctx.user.id]);}
  }
  if (marketingSet) {
    await query(ctx.deps.query, MARKETING_UPSERT, [ctx.user.id, now, body.marketing]);
    await query(ctx.deps.query, MARKETING_EVENT, [crypto.randomUUID(), ctx.user.id, body.marketing, "consents", now]);
  }
  const row = await load(ctx);
  if (referenceSet) {return data(200, view(body.referenceData === true, ts(now), row, ctx.now), ctx.rid);}
  return data(200, view(asBool(row?.reference_data), ts(row?.updated_at), row, ctx.now), ctx.rid);
};

const putTerms = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const allowed = new Set(["age14", "serviceTerms", "privacy", "marketing", "termsVersion"]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  }
  const sent = REQUIRED.filter((key) => key in body);
  if (sent.length > 0 && sent.length !== REQUIRED.length) {
    const missing = REQUIRED.find((key) => !(key in body)) ?? sent[0];
    throw fieldError(missing, "must be true");
  }
  for (const key of sent) {
    if (body[key] !== true) {throw fieldError(key, "cannot be turned off");}
  }
  const agree = sent.length === REQUIRED.length;
  let version: string | null = null;
  if ("termsVersion" in body) {
    if (!agree) {throw fieldError("termsVersion", "send it with the required terms");}
    if (typeof body.termsVersion !== "string" || body.termsVersion.length < 1 || body.termsVersion.length > 64) {
      throw fieldError("termsVersion", "must be 1-64 characters");
    }
    version = body.termsVersion;
  } else if (agree) {
    version = TERMS_VERSION;
  }
  const marketingSet = "marketing" in body;
  if (marketingSet && typeof body.marketing !== "boolean") {throw fieldError("marketing", "must be a boolean");}
  if (!agree && !marketingSet) {throw new HttpError(400, "VALIDATION_ERROR", "request body required");}
  const now = ctx.now.toISOString();
  const marketing = marketingSet ? body.marketing : false;
  let replaced = false;
  if (agree && version !== null && version !== undefined) {
    const existing = await load(ctx);
    const stored = existing?.terms_version === null || existing?.terms_version === undefined ? null : String(existing.terms_version);
    if (stored !== null && stored !== version) {
      await query(ctx.deps.query, REPLACE_TERMS, [ctx.user.id, now, version, marketingSet, marketing, crypto.randomUUID()]);
      replaced = true;
    }
  }
  if (!replaced) {
    await query(ctx.deps.query, TERMS_UPSERT, [ctx.user.id, now, agree, version, marketingSet, marketing]);
  }
  if (marketingSet) {
    await query(ctx.deps.query, MARKETING_EVENT, [crypto.randomUUID(), ctx.user.id, body.marketing, "terms", now]);
  }
  return getConsents(ctx);
};

export const dispatchConsents = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (path === TERMS_PATH) {
    if (ctx.request.method === "PUT") {return putTerms(ctx);}
    return null;
  }
  if (path !== PATH) {return null;}
  if (ctx.request.method === "GET") {return getConsents(ctx);}
  if (ctx.request.method === "PUT") {return putConsents(ctx);}
  return null;
};
