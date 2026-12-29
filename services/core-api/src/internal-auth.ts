import { timingSafeEqual } from "node:crypto";

import { refuseAgentApply } from "./apply-consent.ts";
import { one, query as run } from './db.ts';
import type { Query } from './db.ts';
import { HttpError, parseUuid } from "./http.ts";
import type { CoreEnv, UserRow } from "./types.ts";

const ACT_AS_USER = `SELECT id, display_name, locale, time_zone, plan, subscription_status, stripe_customer_id, period_ends_at, created_at, is_employer, email, provider,
  (SELECT company_id FROM company_members WHERE company_members.user_id = users.id) AS company_id,
  (SELECT role FROM company_members WHERE company_members.user_id = users.id) AS company_role,
  (SELECT c.terms_version FROM user_consents c WHERE c.user_id = users.id AND c.age14_at IS NOT NULL) AS consented_terms_version
  FROM users WHERE id = $1`;

// claimed: the card this call holds. A failed call gives it back (releaseApproval), so a request the
// handler rejects never spends the person's approval.
export type ActAs = { userId: string; companyId: string | null; claimed: Array<{ id: string; key: string | null }> };

export const ACT_AS_ROUTES: ReadonlyArray<readonly [RegExp, ReadonlySet<string>]> = [
  [/^\/api\/v1\/postings$/, new Set(["GET", "POST"])],
  [/^\/api\/v1\/postings\/[^/]+$/, new Set(["GET", "PATCH"])],
  [/^\/api\/v1\/postings\/[^/]+\/bookmark$/, new Set(["POST", "DELETE"])],
  [/^\/api\/v1\/postings\/[^/]+\/(apply|close)$/, new Set(["POST"])],
  [/^\/api\/v1\/postings\/[^/]+\/(applicants|applicant-counts)$/, new Set(["GET"])],
  [/^\/api\/v1\/postings\/[^/]+\/applicants\/[^/]+$/, new Set(["GET", "PATCH"])],
  [/^\/api\/v1\/me\/(bookmarks|offers)$/, new Set(["GET"])],
  [/^\/api\/v1\/me\/offers\/[^/]+$/, new Set(["GET"])],
  [/^\/api\/v1\/me\/offers\/[^/]+\/(accept|decline|messages)$/, new Set(["POST"])],
  [/^\/api\/v1\/me\/profile$/, new Set(["GET", "PATCH"])],
  [/^\/api\/v1\/me\/agenda$/, new Set(["GET"])],
  [/^\/api\/v1\/calendar\/events$/, new Set(["GET", "POST"])],
  [/^\/api\/v1\/calendar\/events\/[^/]+$/, new Set(["PATCH", "DELETE"])],
  // Gmail/Calendar read tools: search/read synced mail, refresh and read calendar events.
  [/^\/api\/v1\/integrations\/google$/, new Set(["GET"])],
  [/^\/api\/v1\/integrations\/google\/sync$/, new Set(["POST"])],
  [/^\/api\/v1\/integrations\/google\/messages(\/[^/]+)?$/, new Set(["GET"])],
  [/^\/api\/v1\/integrations\/google\/events$/, new Set(["GET", "POST"])],
  [/^\/api\/v1\/integrations\/google\/calendar\/watch$/, new Set(["POST"])],
  [/^\/api\/v1\/integrations\/drive$/, new Set(["GET"])],
  [/^\/api\/v1\/integrations\/drive\/import$/, new Set(["POST"])],
  [/^\/api\/v1\/integrations\/notion\/pages$/, new Set(["GET"])],
  [/^\/api\/v1\/integrations\/notion\/import$/, new Set(["POST"])],
  [/^\/api\/v1\/integrations\/github\/(repo-files|contents)$/, new Set(["GET"])],
  // F-10 service-connection registry and the user's inbound alias status.
  [/^\/api\/v1\/bots\/[^/]+\/services$/, new Set(["GET"])],
  [/^\/api\/v1\/integrations\/email\/alias$/, new Set(["GET"])],
  // Bot tool update_application_stage: the user's own application stage, after the card (services/ai policy ASK_UNLESS_BYPASS).
  [/^\/api\/v1\/applications\/[^/]+$/, new Set(["PATCH"])],
  [/^\/api\/v1\/posts$/, new Set(["GET", "POST"])],
  // Code session @ file mentions: code-api lists the session user's repository files.
  [/^\/api\/v1\/integrations\/github\/repo-files$/, new Set(["GET"])],
  // Code runs: code-api reserves and settles credits, issues the run key, mints the token to push an approved publish, and opens the run's pull request (routes/code-runs.ts).
  [/^\/api\/v1\/internal\/code-runs$/, new Set(["POST"])],
  [/^\/api\/v1\/internal\/code-runs\/[^/]+\/(settle|pull-request|push-token|key|own-key|changes)$/, new Set(["POST"])],
  [/^\/api\/v1\/internal\/code-runs\/lost$/, new Set(["POST"])],
  // Code attachments: code-api asks what an attached PDF holds (pdf-check.ts).
  [/^\/api\/v1\/internal\/pdf-check$/, new Set(["POST"])],
  // The same for an attached picture (picture-check.ts).
  [/^\/api\/v1\/internal\/picture-mask$/, new Set(["POST"])],
  // Code pushes: code-api tells the session owner a run ended or an action waits (routes/code-notifications.ts).
  [/^\/api\/v1\/internal\/notifications\/code$/, new Set(["POST"])],
  // Code publishes: code-api files a published project as a career evidence draft (routes/code-evidence.ts).
  [/^\/api\/v1\/internal\/code-sessions\/[^/]+\/published$/, new Set(["POST"])],
  // Code actions: code-api reads the session pull request and runs an approved merge, issue or comment (routes/code-actions.ts).
  [/^\/api\/v1\/internal\/code-actions\/[^/]+\/(pull-state|merge|issue|comment)$/, new Set(["POST"])],
  // 4-6: the propose_followup tool, after the user approved its card.
  [/^\/api\/v1\/internal\/bots\/[^/]+\/followups$/, new Set(["POST"])],
  // Vault: the AI opens a secure-input card, asks whether a secret exists, and reveals one from the browser fill step only (routes/vault.ts).
  [/^\/api\/v1\/internal\/vault\/requests$/, new Set(["POST"])],
  [/^\/api\/v1\/vault\/sites$/, new Set(["GET"])],
  [/^\/api\/v1\/internal\/vault\/secrets\/[^/]+\/status$/, new Set(["GET"])],
  [/^\/api\/v1\/internal\/vault\/secrets\/[^/]+\/reveal$/, new Set(["POST"])],
  // Vault stage 2: the AI stores and reads the site's own cookies; Google's never reach it.
  [/^\/api\/v1\/internal\/vault\/site-sessions\/[^/]+$/, new Set(["PUT", "GET", "DELETE"])],
  // Browser worker: append-only action log (I-10) and the 60s one-time live-view token (J-31).
  [/^\/api\/v1\/internal\/browser\/actions$/, new Set(["POST"])],
  [/^\/api\/v1\/internal\/browser\/viewer-token$/, new Set(["POST"])],
  // Browser worker: how long a cloud browser of the user was open (browser-charge.ts).
  [/^\/api\/v1\/internal\/browser\/usage$/, new Set(["POST"])],
  [/^\/api\/v1\/posts\/[^/]+\/comments$/, new Set(["POST"])],
  [/^\/api\/v1\/users\/[^/]+\/follow$/, new Set(["POST"])],
  [/^\/api\/v1\/companies\/me(\/postings)?$/, new Set(["GET"])],
  [/^\/api\/v1\/profiles$/, new Set(["GET"])],
  [/^\/api\/v1\/profiles\/[^/]+$/, new Set(["GET"])],
  [/^\/api\/v1\/profiles\/[^/]+\/offer$/, new Set(["POST"])],
  [/^\/api\/v1\/documents\/[^/]+\/edits$/, new Set(["POST"])],
];

// User-data writes the AI makes for an account. Everything else act-as can call (GETs, google sync/watch, the current
// text of a Drive file or Notion page the user picked,
// all /api/v1/internal/* code, vault, browser log routes) is a read or infrastructure, not an AI write.
export const AI_WRITE_ROUTES: ReadonlyArray<readonly [RegExp, ReadonlySet<string>]> = [
  [/^\/api\/v1\/postings$/, new Set(["POST"])],
  [/^\/api\/v1\/postings\/[^/]+$/, new Set(["PATCH"])],
  [/^\/api\/v1\/postings\/[^/]+\/bookmark$/, new Set(["POST", "DELETE"])],
  [/^\/api\/v1\/postings\/[^/]+\/(apply|close)$/, new Set(["POST"])],
  [/^\/api\/v1\/postings\/[^/]+\/applicants\/[^/]+$/, new Set(["PATCH"])],
  [/^\/api\/v1\/me\/offers\/[^/]+\/(accept|decline|messages)$/, new Set(["POST"])],
  [/^\/api\/v1\/me\/profile$/, new Set(["PATCH"])],
  [/^\/api\/v1\/calendar\/events$/, new Set(["POST"])],
  [/^\/api\/v1\/calendar\/events\/[^/]+$/, new Set(["PATCH", "DELETE"])],
  [/^\/api\/v1\/integrations\/google\/events$/, new Set(["POST"])],
  [/^\/api\/v1\/applications\/[^/]+$/, new Set(["PATCH"])],
  [/^\/api\/v1\/posts$/, new Set(["POST"])],
  [/^\/api\/v1\/posts\/[^/]+\/comments$/, new Set(["POST"])],
  [/^\/api\/v1\/users\/[^/]+\/follow$/, new Set(["POST"])],
  [/^\/api\/v1\/profiles\/[^/]+\/offer$/, new Set(["POST"])],
  [/^\/api\/v1\/documents\/[^/]+\/edits$/, new Set(["POST"])],
];

const isAiWrite = (method: string, path: string): boolean =>
  AI_WRITE_ROUTES.some(([pattern, methods]) => methods.has(method) && pattern.test(path));

// AI calls that commit the user need the TOOL_ACTION card the user approved for the same target, in
// every access mode (약관 9조3항). services/ai/src/app/harness/policy.py ALWAYS_ASK_TOOLS asks for them.
// A company's writes that reach people outside it need their card too, whatever headers the call has:
// the posting's company or the actor's membership decides, not x-push-company.
// need() names the approved tool and the exact target its tool_args must contain, or null for no card.
type Json = string | number | boolean | null | Array<Json> | { [key: string]: Json };
type JsonObject = { [key: string]: Json };
type Need = { tool: string; target: JsonObject } | null;
type Asked = { match: RegExpExecArray; request: Request; query: Query; userId: string; companyId: string | null };
type ApprovalRoute = { method: string; pattern: RegExp; need: (asked: Asked) => Promise<Need> };

const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const jsonBody = async (request: Request): Promise<JsonObject> => {
  const body: unknown = await request.clone().json().catch(() => null);
  return isJsonObject(body) ? body : {};
};

const refuse = (): never => {
  throw new HttpError(403, "APPROVAL_REQUIRED", "the user has not approved this action");
};

const pathKeys = (match: RegExpExecArray, keys: ReadonlyArray<string>): JsonObject =>
  Object.fromEntries(keys.map((key, i) => [key, decodeURIComponent(match[i + 1])]));

// A missing field stays null, which no approved card contains.
const bodyKeys = (body: JsonObject, keys: ReadonlyArray<string>): JsonObject =>
  Object.fromEntries(keys.map((key) => [key, body[key] ?? null]));

const fixed = (tool: string, keys: ReadonlyArray<string>, fields: ReadonlyArray<string> = []) =>
  async ({ match, request }: Asked): Promise<Need> => ({ tool, target: { ...pathKeys(match, keys), ...bodyKeys(await jsonBody(request), fields) } });

const companyOf = async ({ query, userId, companyId }: Asked): Promise<string | null> => {
  if (companyId) {return companyId;}
  const row = await one(query, "SELECT company_id FROM company_members WHERE user_id = $1", [userId]);
  return row?.company_id ? String(row.company_id) : null;
};

const postingOf = async ({ match, query }: Asked): Promise<{ id: string; status: string } | null> => {
  const id = parseUuid(decodeURIComponent(match[1]));
  if (!id) {return null;}
  const row = await one(query, "SELECT status FROM job_postings WHERE id = $1 AND company_id IS NOT NULL", [id]);
  return row ? { id, status: String(row.status) } : null;
};

const onlyKeys = (body: JsonObject, allowed: ReadonlyArray<string>): void => {
  if (Object.keys(body).some((key) => !allowed.includes(key))) {refuse();}
};

// Publishing binds the one change it makes; editing a live posting binds the text it writes.
const postingPatch = async (asked: Asked): Promise<Need> => {
  const posting = await postingOf(asked);
  if (!posting) {return null;}
  const body = await jsonBody(asked.request);
  if ("status" in body) {
    if (body.status !== "OPEN") {refuse();}
    onlyKeys(body, ["status", "expectedRevision"]);
    return { tool: "publish_posting", target: { posting_id: posting.id } };
  }
  if (posting.status === "DRAFT") {return null;}
  onlyKeys(body, ["title", "description", "expectedRevision"]);
  // The tool omits an empty field and its card stores "", so a title-only change matches only a title-only card.
  return { tool: "update_published_posting", target: { posting_id: posting.id, title: body.title ?? "", description: body.description ?? "" } };
};

const close = async (asked: Asked): Promise<Need> => {
  const posting = await postingOf(asked);
  return posting ? { tool: "close_posting", target: { posting_id: posting.id } } : null;
};

const asCompany = (tool: string, keys: ReadonlyArray<string>, fields: ReadonlyArray<string>) =>
  async (asked: Asked): Promise<Need> => ((await companyOf(asked)) ? fixed(tool, keys, fields)(asked) : null);

// The card shows a title and a time, so a body that also carries something else (notes) is refused, not sent unseen.
const googleEvent = async (asked: Asked): Promise<Need> => {
  const fields = ["title", "startsAt", "endsAt"];
  onlyKeys(await jsonBody(asked.request), fields);
  return fixed("create_google_event", [], fields)(asked);
};

const APPROVAL_ROUTES: ReadonlyArray<ApprovalRoute> = [
  { method: "POST", pattern: /^\/api\/v1\/postings\/([^/]+)\/apply$/, need: fixed("apply_to_posting", ["posting_id"], ["documentIds", "sourceIds"]) },
  { method: "POST", pattern: /^\/api\/v1\/me\/offers\/([^/]+)\/accept$/, need: fixed("accept_offer", ["offer_id"]) },
  { method: "PATCH", pattern: /^\/api\/v1\/postings\/([^/]+)\/applicants\/([^/]+)$/, need: fixed("change_applicant_stage", ["posting_id", "application_id"], ["stage"]) },
  { method: "PATCH", pattern: /^\/api\/v1\/postings\/([^/]+)$/, need: postingPatch },
  { method: "POST", pattern: /^\/api\/v1\/postings\/([^/]+)\/close$/, need: close },
  { method: "POST", pattern: /^\/api\/v1\/profiles\/([^/]+)\/offer$/, need: asCompany("send_offer", ["profile_id"], ["message"]) },
  { method: "POST", pattern: /^\/api\/v1\/posts$/, need: asCompany("create_company_post", [], ["category", "title", "body"]) },
  { method: "POST", pattern: /^\/api\/v1\/integrations\/google\/calendar\/watch$/, need: fixed("watch_calendar", []) },
  { method: "POST", pattern: /^\/api\/v1\/integrations\/google\/events$/, need: googleEvent },
  { method: "POST", pattern: /^\/api\/v1\/internal\/bots\/([^/]+)\/followups$/, need: fixed("propose_followup", [], ["at", "note"]) },
];

// Cards stored before the AI service wrote tool_args as an object hold a JSON string; unwrap it.
const CONSUME_APPROVAL = `UPDATE approvals SET consumed_at = COALESCE(consumed_at, now()), consumed_key = $5::uuid
  WHERE id = $1 AND $2::uuid IN (user_id, decided_by) AND kind = 'TOOL_ACTION'
  AND tool_name = $3 AND status = 'APPROVED' AND option_id = 'approve'
  AND (CASE WHEN jsonb_typeof(tool_args) = 'string' THEN (tool_args #>> '{}')::jsonb ELSE tool_args END) @> $4::jsonb
  AND (consumed_at IS NULL OR consumed_key = $5::uuid)
  RETURNING id, (consumed_at = now()) AS fresh`;

const CONSUME_ANY_APPROVAL = `UPDATE approvals SET consumed_at = COALESCE(consumed_at, now()), consumed_key = $3::uuid WHERE id = $1 AND $2::uuid IN (user_id, decided_by) AND kind = 'TOOL_ACTION' AND status = 'APPROVED' AND option_id = 'approve' AND (consumed_at IS NULL OR consumed_key = $3::uuid) RETURNING id`;

const RELEASE_APPROVAL = `UPDATE approvals SET consumed_at = NULL, consumed_key = NULL
  WHERE id = $1 AND consumed_key IS NOT DISTINCT FROM $2::uuid AND consumed_at IS NOT NULL`;

const requireApproval = async (request: Request, path: string, userId: string, companyId: string | null, query: Query): Promise<ActAs["claimed"]> => {
  const claimed: ActAs["claimed"] = [];
  try {
    await claimEach(request, path, userId, companyId, query, claimed);
  } catch (error) {
    // A refusal or a failed read after an earlier claim gives that claim back.
    for (const card of claimed) {await run(query, RELEASE_APPROVAL, [card.id, card.key]);}
    throw error;
  }
  return claimed;
};

const claimEach = async (request: Request, path: string, userId: string, companyId: string | null, query: Query, claimed: ActAs["claimed"]): Promise<void> => {
  let bound = false;
  for (const route of APPROVAL_ROUTES) {
    const match = request.method === route.method ? route.pattern.exec(path) : null;
    if (!match) {continue;}
    const need = await route.need({ match, request, query, userId, companyId });
    if (!need) {continue;}
    bound = true;
    const approvalId = parseUuid(request.headers.get("x-push-approval") || "");
    const retryKey = parseUuid(request.headers.get("idempotency-key") || "");
    const row = approvalId ? await one(query, CONSUME_APPROVAL, [approvalId, userId, need.tool, JSON.stringify(need.target), retryKey]) : null;
    if (!row || !approvalId) {refuse();}
    // A retry of a call that already spent the card holds nothing new to give back.
    else if (row.fresh === true || row.fresh === "t") {claimed.push({ id: approvalId, key: retryKey });}
  }
  if (bound || !isAiWrite(request.method, path) || !request.headers.has("x-push-approval")) {return;}
  const approvalId = parseUuid(request.headers.get("x-push-approval") || "");
  if (!approvalId) {throw new HttpError(403, "APPROVAL_REQUIRED", "approval card is not valid");}
  const retryKey = parseUuid(request.headers.get("idempotency-key") || "");
  const row = await one(query, CONSUME_ANY_APPROVAL, [approvalId, userId, retryKey]);
  if (!row) {throw new HttpError(403, "APPROVAL_REQUIRED", "approval card is not valid");}
  claimed.push({ id: approvalId, key: retryKey });
};

export const releaseApproval = async (query: Query, acted: ActAs): Promise<void> => {
  for (const card of acted.claimed) {await run(query, RELEASE_APPROVAL, [card.id, card.key]);}
};

export const actAsAllowed = (method: string, path: string): boolean =>
  ACT_AS_ROUTES.some(([pattern, methods]) => methods.has(method) && pattern.test(path));

const secretMatches = (presented: string, expected: string): boolean => {
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
};

const isNil = (value: unknown): value is null | undefined => value === null || value === undefined;

const textOrNull = (value: unknown): string | null => (isNil(value) || value === "" ? null : String(value));

type UserColumns = {
  id?: unknown; display_name?: unknown; locale?: unknown; time_zone?: unknown; email?: unknown; provider?: unknown; plan?: unknown;
  subscription_status?: unknown; stripe_customer_id?: unknown; period_ends_at?: unknown; created_at?: unknown;
  is_employer?: unknown; company_id?: unknown; company_role?: unknown; consented_terms_version?: unknown;
};

const userFrom = (row: UserColumns, companyId: string | null): UserRow => ({
  id: String(row.id),
  displayName: String(row.display_name ?? ""),
  locale: String(row.locale ?? "ko"),
  timeZone: textOrNull(row.time_zone),
  email: isNil(row.email) ? "" : String(row.email),
  provider: isNil(row.provider) ? "" : String(row.provider),
  plan: String(row.plan ?? "FREE"),
  subscriptionStatus: String(row.subscription_status ?? "NONE"),
  stripeCustomerId: isNil(row.stripe_customer_id) ? null : String(row.stripe_customer_id),
  periodEndsAt: isNil(row.period_ends_at) ? null : String(row.period_ends_at),
  createdAt: String(row.created_at),
  accountType: row.is_employer === true || row.is_employer === "t" || row.is_employer === "true" || row.is_employer === 1 ? "EMPLOYER" : "PERSONAL",
  companyId: companyId ?? textOrNull(row.company_id),
  companyRole: textOrNull(row.company_role),
  termsVersion: textOrNull(row.consented_terms_version),
});

export const actAs = async (request: Request, env: CoreEnv, query: Query): Promise<ActAs | null> => {
  const hasSecret = request.headers.has("x-push-internal-secret");
  const hasAct = request.headers.has("x-push-act-as");
  const hasCompany = request.headers.has("x-push-company");
  if (!hasSecret && !hasAct && !hasCompany) {return null;}
  const expected = (env.INTERNAL_API_SECRET || "").trim();
  const presented = request.headers.get("x-push-internal-secret") || "";
  if (!expected || !secretMatches(presented, expected)) {
    throw new HttpError(401, "UNAUTHORIZED", "unauthorized");
  }
  if (!hasAct) {return null;}
  const path = new URL(request.url).pathname;
  if (!actAsAllowed(request.method, path)) {
    throw new HttpError(403, "FORBIDDEN", "not available to the ai worker");
  }
  await refuseAgentApply(request, new URL(request.url).pathname, env);
  const userId = parseUuid(request.headers.get("x-push-act-as") || "");
  if (!userId) {throw new HttpError(401, "UNAUTHORIZED", "unauthorized");}
  const companyRaw = hasCompany ? request.headers.get("x-push-company") || "" : "";
  const companyId = companyRaw ? parseUuid(companyRaw) : null;
  if (companyRaw && !companyId) {throw new HttpError(401, "UNAUTHORIZED", "unauthorized");}
  if (companyId) {
    const member = await one(query, "SELECT 1 FROM company_members WHERE user_id = $1 AND company_id = $2", [userId, companyId]);
    if (!member) {throw new HttpError(403, "FORBIDDEN", "not a member of this company");}
  }
  if (isAiWrite(request.method, path)) {
    const settings = await one(query, "SELECT to_jsonb(s) ->> 'ai_access_mode' AS mode FROM user_settings s WHERE s.user_id = $1", [userId]);
    if (settings?.mode === "READ_ONLY") {
      throw new HttpError(403, "READ_ONLY", "this account lets the AI read only");
    }
  }
  const claimed = await requireApproval(request, path, userId, companyId, query);
  return { userId, companyId, claimed };
};

export const userForActAs = async (query: Query, acted: Pick<ActAs, "userId" | "companyId">): Promise<UserRow> => {
  const row = await one(query, ACT_AS_USER, [acted.userId]);
  if (!row) {throw new HttpError(401, "UNAUTHORIZED", "unauthorized");}
  return userFrom(row, acted.companyId);
};
