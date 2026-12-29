import { one, query } from "../db.ts";
import { HttpError, asBool, data, fieldError } from "../http.ts";
import { enqueueIngestAfterSave } from "../jobs/ingest.ts";
import { stopRuns } from "../stop-runs.ts";
import { ts } from "../page.ts";
import { isVersion, terms15Apply } from "../../../code-api/src/terms.ts";
import { agreedTermsVersion, compareVersions, termsValid } from "../terms-versions.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";
import { join } from "./bot-access.ts";
import { countryOf, saveCountry } from "./country.ts";
import { errorForLog } from "../error-log.ts";
import { isJsonObject } from "../json.ts";

type Row = NonNullable<Awaited<ReturnType<typeof one>>>;

const PATH = "/api/v1/me/consents";
const TERMS_PATH = "/api/v1/me/consents/terms";
// The wordings of the optional Bot memory consent; a new wording is a new version. 2.0 also covers saved memories.
const MEMORY_VERSIONS = ["1.0", "1.1", "2.0"];
export const CONVERSATION_MEMORY_VERSION = "1.0";
/** On once the app with the 2.0 wording is out: an agreement to older wording then counts as off (AI: memory_consent.py). */
const memory2Required = (env: Ctx["env"]): boolean => env.MEMORY_CONSENT_2_REQUIRED === "true";
/** Stored when a client names no version: it did not say that it showed the current notice. The current one is ai_transfer_needs() in SQL. */
const AI_TRANSFER_VERSION = "1.0";
/** The notice that also names the time zone. It is shown to an account that terms 1.5 cover, and it is an offer: 2.0 stays good. */
const AI_TRANSFER_2_1 = "2.1";
/** The reference data text a client must have shown. */
const REFERENCE_VERSION = "2.0";
/** False means nobody is asked, nothing is turned on and an earlier agreement counts as off (AI: store_jobs.py). The 2.0 text promises that no sentence of a document is stored or used. */
const REFERENCE_AVAILABLE: boolean = false;
const REQUIRED = ["age14", "serviceTerms", "privacy"] as const;
const SELECT = "SELECT reference_data, updated_at, terms_version, age14_at, service_terms_at, privacy_at, marketing, marketing_at, ai_transfer_version, ai_transfer_at, ai_transfer_declined_version, conversation_memory, conversation_memory_at, conversation_memory_version, ai_transfer_needs(ai_transfer_version) AS ai_transfer_needs, reference_version, reference_at, reference_cancelled_at FROM user_consents WHERE user_id = $1";
const MEMORY_UPSERT = "INSERT INTO user_consents (user_id, conversation_memory, conversation_memory_at, conversation_memory_version) "
  + "VALUES ($1, $2::boolean, $3::timestamptz, $4::text) ON CONFLICT (user_id) DO UPDATE SET "
  + "conversation_memory = EXCLUDED.conversation_memory, conversation_memory_at = EXCLUDED.conversation_memory_at, "
  + "conversation_memory_version = EXCLUDED.conversation_memory_version";
// After the consent row is off: the AI's insert holds that row FOR SHARE, so a turn saved meanwhile is gone too.
const MEMORY_CLEAR = "DELETE FROM conversation_memories WHERE user_id = $1";
// $4 is the version of an answer to the current question; null turns it off without answering.
const REFERENCE_UPSERT = "INSERT INTO user_consents (user_id, reference_data, updated_at, reference_version, reference_at) "
  + "VALUES ($1, $2, $3::timestamptz, $4::text, CASE WHEN $4::text IS NULL THEN NULL ELSE $3::timestamptz END) "
  + "ON CONFLICT (user_id) DO UPDATE SET reference_data = EXCLUDED.reference_data, updated_at = EXCLUDED.updated_at, "
  + "reference_version = COALESCE(EXCLUDED.reference_version, user_consents.reference_version), "
  + "reference_at = COALESCE(EXCLUDED.reference_at, user_consents.reference_at)";
const AI_TRANSFER_GRANT = "INSERT INTO user_consents (user_id, ai_transfer_version, ai_transfer_at) VALUES ($1,$2,$3) "
  + "ON CONFLICT (user_id) DO UPDATE SET ai_transfer_version = EXCLUDED.ai_transfer_version, ai_transfer_at = EXCLUDED.ai_transfer_at, "
  + "ai_transfer_declined_version = NULL, ai_transfer_declined_at = NULL "
  // An older app never replaces an agreement to the current notice.
  + "WHERE user_consents.ai_transfer_at IS NULL OR ai_transfer_needs(user_consents.ai_transfer_version) IS NOT NULL "
  + "OR ai_transfer_needs(EXCLUDED.ai_transfer_version) IS NULL";
const AI_TRANSFER_CLEAR = "INSERT INTO user_consents (user_id, ai_transfer_version, ai_transfer_at) VALUES ($1,NULL,NULL) "
  + "ON CONFLICT (user_id) DO UPDATE SET ai_transfer_version = NULL, ai_transfer_at = NULL, "
  + "ai_transfer_declined_version = NULL, ai_transfer_declined_at = NULL";
// Only an agreement in force can have a later text declined. The agreement itself is not touched.
const AI_TRANSFER_DECLINE = "UPDATE user_consents SET ai_transfer_declined_version = $2, ai_transfer_declined_at = $3::timestamptz "
  + "WHERE user_id = $1 AND ai_transfer_at IS NOT NULL";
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
// A newer terms_version is a new agreement. The previous row is the proof, so it is copied
// before the live row is overwritten. The same or an older version stays on TERMS_UPSERT (COALESCE).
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

const termsOf = (row: Row | null, ctx: Ctx) => {
  const version = row?.terms_version === null || row?.terms_version === undefined ? null : String(row.terms_version);
  return {
    version,
    age14At: ts(row?.age14_at),
    serviceTermsAt: ts(row?.service_terms_at),
    privacyAt: ts(row?.privacy_at),
    marketing: asBool(row?.marketing),
    marketingAt: ts(row?.marketing_at),
    termsValid: termsValid(version, ctx.env, ctx.now),
  };
};

const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

/** Whether the user confirmed the current notice. */
const transferValid = (row: Row | null): boolean => ts(row?.ai_transfer_at) !== null && row?.ai_transfer_needs === null;

/** Whether the stored agreement is to an older text than this one. Employer texts have no number and are never older. */
const agreedOlderThan = (row: Row | null, version: string): boolean => {
  const stored = textOrNull(row?.ai_transfer_version);
  return transferValid(row) && stored !== null && isVersion(stored) && compareVersions(stored, version) < 0;
};

const aiTransferOf = (row: Row | null, ctx: Ctx) => {
  const covered = terms15Apply(textOrNull(row?.age14_at) === null ? null : textOrNull(row?.terms_version), ctx.env, ctx.now);
  return {
    version: textOrNull(row?.ai_transfer_version),
    at: ts(row?.ai_transfer_at),
    aiTransferValid: transferValid(row),
    noticeVersion: covered ? AI_TRANSFER_2_1 : "2.0",
    updateOffered: covered && agreedOlderThan(row, AI_TRANSFER_2_1) && textOrNull(row?.ai_transfer_declined_version) !== AI_TRANSFER_2_1,
  };
};

const referenceOf = (row: Row | null) => ({
  available: REFERENCE_AVAILABLE,
  version: textOrNull(row?.reference_version),
  at: ts(row?.reference_at),
  // Only someone whose earlier agreement was cancelled is asked again, and only until they answer.
  askAgain: REFERENCE_AVAILABLE && ts(row?.reference_cancelled_at) !== null && textOrNull(row?.reference_version) === null,
});

const memoryOf = (env: Ctx["env"], row: Row | null) => ({
  enabled: asBool(row?.conversation_memory) && (!memory2Required(env) || row?.conversation_memory_version === "2.0"),
  // The wording to show now, and whether it covers saved memories.
  consentVersion: memory2Required(env) ? "2.0" : "1.1",
  coversSavedMemories: memory2Required(env),
  version: row?.conversation_memory_version === null || row?.conversation_memory_version === undefined ? null : String(row.conversation_memory_version),
  at: ts(row?.conversation_memory_at),
});

const view = (row: Row | null, ctx: Ctx) => ({
  referenceData: REFERENCE_AVAILABLE && asBool(row?.reference_data),
  updatedAt: ts(row?.updated_at),
  referenceConsent: referenceOf(row),
  terms: termsOf(row, ctx),
  aiTransfer: aiTransferOf(row, ctx),
  conversationMemory: memoryOf(ctx.env, row),
});

const load = async (ctx: Ctx): Promise<Row | null> =>
  one(ctx.deps.query, SELECT, [ctx.user.id]);

/** The terms part of GET me/consents. */
export const termsState = async (ctx: Ctx) => termsOf(await load(ctx), ctx);

const getConsents = async (ctx: Ctx): Promise<Response> => {
  const row = await load(ctx);
  return data(200, view(row, ctx), ctx.rid);
};

/** Scanned files uploaded before the AI transfer consent were kept unread; the new consent reads them. */
const readScansNow = async (ctx: Ctx): Promise<void> => {
  const { rows } = await query(ctx.deps.query,
    "SELECT id FROM sources WHERE user_id = $1 AND mime_type = 'application/pdf' AND text_quality = 'UNREADABLE' AND ocr_text IS NULL ORDER BY created_at DESC LIMIT 20",
    [ctx.user.id]);
  for (const row of rows) {await enqueueIngestAfterSave(ctx, { sourceId: String(row.id) });}
};

const putConsents = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const referenceSet = "referenceData" in body;
  const aiSet = "aiTransfer" in body;
  const memorySet = "conversationMemory" in body;
  const marketingSet = "marketing" in body;
  const declinedSet = "aiTransferDeclinedVersion" in body;
  if (!referenceSet && !aiSet && !memorySet && !marketingSet && !declinedSet) {throw fieldError("referenceData", "must be a boolean");}
  if (referenceSet && typeof body.referenceData !== "boolean") {throw fieldError("referenceData", "must be a boolean");}
  if (aiSet && typeof body.aiTransfer !== "boolean") {throw fieldError("aiTransfer", "must be a boolean");}
  if (memorySet && typeof body.conversationMemory !== "boolean") {throw fieldError("conversationMemory", "must be a boolean");}
  if (marketingSet && typeof body.marketing !== "boolean") {throw fieldError("marketing", "must be a boolean");}
  const aiVersion = body.aiTransferVersion;
  if (aiVersion !== undefined && (typeof aiVersion !== "string" || aiVersion.length < 1 || aiVersion.length > 64)) {
    throw fieldError("aiTransferVersion", "must be 1-64 characters");
  }
  const referenceVersion = body.referenceDataVersion;
  if (referenceVersion !== undefined && (!referenceSet || referenceVersion !== REFERENCE_VERSION)) {
    throw fieldError("referenceDataVersion", `must be ${REFERENCE_VERSION}, together with referenceData`);
  }
  const memoryVersion = body.conversationMemoryVersion;
  if (memoryVersion !== undefined && (typeof memoryVersion !== "string" || !MEMORY_VERSIONS.includes(memoryVersion))) {
    throw fieldError("conversationMemoryVersion", `must be one of ${MEMORY_VERSIONS.join(", ")}`);
  }
  // An older app sends only referenceData: true for the AI overseas transfer, so it still grants it.
  const grantAi = aiSet ? body.aiTransfer === true : body.referenceData === true;
  if (aiVersion !== undefined && !grantAi) {throw fieldError("aiTransferVersion", "send it only with aiTransfer true");}
  if (declinedSet && (body.aiTransferDeclinedVersion !== AI_TRANSFER_2_1 || aiSet || referenceSet)) {
    throw fieldError("aiTransferDeclinedVersion", "must be 2.1, without aiTransfer or referenceData");
  }
  const now = ctx.now.toISOString();
  // referenceData true without the version is an older app that means the AI transfer only.
  if (referenceSet && (body.referenceData !== true || (REFERENCE_AVAILABLE && referenceVersion === REFERENCE_VERSION))) {
    await query(ctx.deps.query, REFERENCE_UPSERT, [ctx.user.id, body.referenceData, now, referenceVersion ?? null]);
    if (!body.referenceData) {
      await query(ctx.deps.query, "DELETE FROM reference_samples WHERE source_user_id = $1", [ctx.user.id]);
    }
  }
  if (grantAi) {
    const before = await load(ctx);
    const sent = typeof aiVersion === "string" ? aiVersion : AI_TRANSFER_VERSION;
    // An app with an older text never replaces an agreement to a newer one.
    const stored = textOrNull(before?.ai_transfer_version);
    const older = transferValid(before) && stored !== null && isVersion(stored) && isVersion(sent) && compareVersions(sent, stored) < 0;
    if (!older) {await query(ctx.deps.query, AI_TRANSFER_GRANT, [ctx.user.id, sent, now]);}
    if (!transferValid(before) && transferValid(await load(ctx))) {await readScansNow(ctx);}
  } else if (aiSet) {
    await query(ctx.deps.query, AI_TRANSFER_CLEAR, [ctx.user.id]);
    await stopRuns(ctx);
  }
  if (declinedSet) {await query(ctx.deps.query, AI_TRANSFER_DECLINE, [ctx.user.id, AI_TRANSFER_2_1, now]);}
  if (typeof body.conversationMemory === "boolean") {
    await query(ctx.deps.query, MEMORY_UPSERT, [ctx.user.id, body.conversationMemory, now, typeof memoryVersion === "string" ? memoryVersion : CONVERSATION_MEMORY_VERSION]);
    if (!body.conversationMemory) {await query(ctx.deps.query, MEMORY_CLEAR, [ctx.user.id]);}
  }
  if (marketingSet) {
    await query(ctx.deps.query, MARKETING_UPSERT, [ctx.user.id, now, body.marketing]);
    await query(ctx.deps.query, MARKETING_EVENT, [crypto.randomUUID(), ctx.user.id, body.marketing, "consents", now]);
  }
  const row = await load(ctx);
  return data(200, view(row, ctx), ctx.rid);
};

/** The join of POST me/bot-access after the consent is saved. A failed join keeps the consent and names the code that
 *  route would have answered, so the app sends only the join again. */
const joinWithTerms = async (ctx: Ctx, agreed: string | null) => {
  try {
    // The session was read before this request saved the agreement.
    const user = { ...ctx.user, termsVersion: agreed ?? ctx.user.termsVersion };
    // POST me/bot-access is closed before valid terms.
    if (!termsValid(user.termsVersion ?? null, ctx.env, ctx.now)) {throw new HttpError(403, "TERMS_REQUIRED", "terms and age confirmation are required");}
    const response = await join({ ...ctx, user });
    const answer: unknown = await response.json();
    return { botAccess: isJsonObject(answer) ? answer.data : null };
  } catch (error) {
    if (!(error instanceof HttpError)) {console.error(`join with terms failed: ${errorForLog(error)}`);}
    return { botAccess: null, botAccessError: { code: error instanceof HttpError ? error.code : "INTERNAL" } };
  }
};

const putTerms = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const allowed = new Set(["age14", "serviceTerms", "privacy", "marketing", "termsVersion", "joinBot", "country"]);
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
  if ("termsVersion" in body && !agree) {throw fieldError("termsVersion", "send it with the required terms");}
  const version = agree ? agreedTermsVersion(body.termsVersion, ctx.env, ctx.now) : null;
  if (agree && version === null) {throw fieldError("termsVersion", "is not a version that can be agreed to now");}
  const marketingSet = "marketing" in body;
  if (marketingSet && typeof body.marketing !== "boolean") {throw fieldError("marketing", "must be a boolean");}
  if (body.joinBot !== undefined && typeof body.joinBot !== "boolean") {throw fieldError("joinBot", "must be a boolean");}
  if ("country" in body && version === null) {throw fieldError("country", "send it with the required terms");}
  const country = "country" in body ? await countryOf(ctx, body.country, version) : null;
  if (!agree && !marketingSet) {throw new HttpError(400, "VALIDATION_ERROR", "request body required");}
  const now = ctx.now.toISOString();
  const marketing = marketingSet ? body.marketing : false;
  let replaced = false;
  if (version !== null) {
    const existing = await load(ctx);
    const stored = existing?.terms_version === null || existing?.terms_version === undefined ? null : String(existing.terms_version);
    // An older text never replaces a newer agreement: the upsert below then keeps the stored version and its times.
    if (stored !== null && !(termsValid(stored, ctx.env, ctx.now) && compareVersions(stored, version) >= 0)) {
      await query(ctx.deps.query, REPLACE_TERMS, [ctx.user.id, now, version, marketingSet, marketing, crypto.randomUUID()]);
      replaced = true;
    }
  }
  if (!replaced) {
    await query(ctx.deps.query, TERMS_UPSERT, [ctx.user.id, now, agree, version, marketingSet, marketing]);
  }
  if (country !== null) {await saveCountry(ctx, country);}
  if (marketingSet) {
    await query(ctx.deps.query, MARKETING_EVENT, [crypto.randomUUID(), ctx.user.id, body.marketing, "terms", now]);
  }
  if (body.joinBot !== true) {return getConsents(ctx);}
  const row = await load(ctx);
  return data(200, { ...view(row, ctx), ...await joinWithTerms(ctx, version) }, ctx.rid);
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
