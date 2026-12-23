import { allowedModels, defaultModel, keyCompanyOf } from "../../code-api/src/models.ts";
import { instanceOf } from "../../code-api/src/sandbox.ts";
import type { KeyCompany } from "../../code-api/src/models.ts";
import { codePlan } from "../../code-api/src/plan.ts";
import { requireAgentConsent } from "./agent-consent.ts";
import { strictBody } from "./body.ts";
import { containerHoldMicro } from "./code-run-prices.ts";
import { CONNECTION_CONSENT_VERSION, requireConnectionConsent, withdrawConnectionConsent } from "./routes/connection-consents.ts";
import { one, query } from "./db.ts";
import type { Query } from "./db.ts";
import { HttpError, data, fieldError, noContent, rateLimited } from "./http.ts";
import { ts } from "./page.ts";
import { allow } from "./ratelimit.ts";
import { stopOwnKeyRuns } from "./stop-runs.ts";
import { switchedOff } from "./switches.ts";
import { compareVersions } from "./terms-versions.ts";
import type { Ctx } from "./types.ts";
import { dataKeyOf, openFields, ringFromEnv, sealFields } from "./vault/crypto.ts";

/**
 * Push Code with the user's own API key: PRO and ULTRA, one key per company, sealed like the saved site logins. The key
 * leaves this service in one place only: `ownRunKey`, asked by the code-api proxy for each model call of a run that is going.
 * It is never in a log, an error, an audit row or an answer of the public API.
 */
export type { KeyCompany };
type KeySource = { service: "anthropic" | "openai"; models: string; shape: RegExp; url: string; headers: (key: string) => Record<string, string> };

const COMPANIES: Readonly<Record<KeyCompany, KeySource>> = {
  // sk-ant-oat is a subscription login and sk-ant-admin an admin key: neither is an API key for models.
  ANTHROPIC: {
    service: "anthropic", models: "anthropic/", shape: /^sk-ant-(?!oat|ort|admin)[\w-]{20,300}$/,
    url: "https://api.anthropic.com/v1/models", headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
  },
  OPENAI: {
    service: "openai", models: "openai/", shape: /^sk-(?!ant-|or-|admin-)[\w-]{20,300}$/,
    url: "https://api.openai.com/v1/models", headers: (key) => ({ authorization: `Bearer ${key}` }),
  },
};
const ALL: ReadonlyArray<KeyCompany> = ["ANTHROPIC", "OPENAI"];

/** The first terms that offer own keys. */
const TERMS_WITH_OWN_KEYS = "1.4";
const CHECKS_PER_HOUR = 5;
const HOUR_MINUTES = 60;
const CHECK_TIMEOUT_MS = 10_000;
/** Model calls one own-key run may make. CODE_KEY_MAX_CALLS replaces it. */
const MAX_CALLS = 500;
const CREDIT_MICRO = 6000;

const aadOf = (userId: string, company: KeyCompany): string => `${userId}|code-api-key|${company}`;

type Refusal = "NOT_AVAILABLE" | "PLAN_REQUIRED" | "TERMS_UPDATE_REQUIRED";

/** Why this user cannot use own keys now, or null. The terms are the ones the user agreed to, read here and not taken from the caller. */
const refusalOf = async (ctx: Ctx): Promise<Refusal | null> => {
  if (switchedOff(ctx.env, "OWN_CODE_KEYS_ENABLED")) {return "NOT_AVAILABLE";}
  if (!codePlan(ctx.user.plan)) {return "PLAN_REQUIRED";}
  const row = await one(ctx.deps.query, "SELECT terms_version FROM user_consents WHERE user_id = $1 AND age14_at IS NOT NULL", [ctx.user.id]);
  const version = String(row?.terms_version ?? "0.0");
  return compareVersions(version, TERMS_WITH_OWN_KEYS) >= 0 ? null : "TERMS_UPDATE_REQUIRED";
};

export const ownKeysAvailable = async (ctx: Ctx): Promise<boolean> => await refusalOf(ctx) === null;

/** Before a key is saved, its agreement is stored or a run starts on it. */
export const requireOwnKeys = async (ctx: Ctx): Promise<void> => {
  const refusal = await refusalOf(ctx);
  if (refusal === "NOT_AVAILABLE") {throw new HttpError(403, "FEATURE_DISABLED", "this feature is not available yet");}
  if (refusal === "PLAN_REQUIRED") {throw new HttpError(403, "PLAN_REQUIRED", "own API keys need the PRO plan", { requiredPlan: "PRO" });}
  if (refusal) {throw new HttpError(403, refusal, "agree to the current terms first", { version: TERMS_WITH_OWN_KEYS });}
};

/** Before a run starts on the user's key: the feature, the agreement for the company and a key that was not refused. */
export const requireOwnKey = async (ctx: Ctx, model: string): Promise<KeyCompany> => {
  const company = keyCompanyOf(model);
  if (!company) {throw new HttpError(403, "MODEL_NOT_ALLOWED", "this model runs on credits only", { field: "model", reason: "OWN_KEY" });}
  await requireOwnKeys(ctx);
  const row = await one(ctx.deps.query, "SELECT status FROM code_api_keys WHERE user_id = $1 AND company = $2", [ctx.user.id, company]);
  if (!row) {throw new HttpError(409, "CODE_KEY_REQUIRED", "save an API key for this company first", { company });}
  if (row.status !== "OK") {throw new HttpError(409, "CODE_KEY_REFUSED", "the company refused this API key", { company });}
  await requireConnectionConsent(ctx, COMPANIES[company].service);
  return company;
};

const KEYS = "SELECT company, last4, status, saved_at FROM code_api_keys WHERE user_id = $1 ORDER BY company";
const CONSENTS = "SELECT service FROM connection_consents WHERE user_id = $1 AND withdrawn_at IS NULL";

/** GET /api/v1/me/code-keys. Saved keys show, and can be deleted, also when they cannot be used. */
export const listCodeKeys = async (ctx: Ctx): Promise<Response> => {
  const [reason, keys, consents] = await Promise.all([
    refusalOf(ctx), query(ctx.deps.query, KEYS, [ctx.user.id]), query(ctx.deps.query, CONSENTS, [ctx.user.id]),
  ]);
  const agreed = new Set(consents.rows.map((row) => String(row.service)));
  const plan = ctx.user.plan;
  return data(200, {
    available: reason === null,
    reason,
    keys: keys.rows.map((row) => ({ company: row.company, last4: row.last4, savedAt: ts(row.saved_at), status: row.status })),
    companies: ALL.map((company) => {
      const { service, models: prefix } = COMPANIES[company];
      const models = allowedModels(plan).filter((model) => model.startsWith(prefix));
      const usual = defaultModel(plan) ?? "";
      return {
        company, models, defaultModel: models.includes(usual) ? usual : models.at(-1) ?? null,
        consentRequired: !agreed.has(service), consentVersion: CONNECTION_CONSENT_VERSION,
      };
    }),
    serverCreditsPer30Min: Math.ceil(Number(containerHoldMicro(instanceOf(ctx.env.CODE_INSTANCE))) / CREDIT_MICRO),
  }, ctx.rid);
};

/** Asks the company for its model list with the key, which costs nothing. The answer's text is not read: it can repeat the key. */
const checkKey = async (ctx: Ctx, company: KeyCompany, key: string): Promise<void> => {
  const { url, headers } = COMPANIES[company];
  const status = await (ctx.deps.fetch ?? fetch)(url, { headers: headers(key), redirect: "manual", signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
    .then(async (res) => {
      await res.body?.cancel();
      return res.status;
    }, () => 0);
  if (status === 200) {return;}
  if (status === 401) {throw new HttpError(422, "CODE_KEY_INVALID", "the company refused this API key", { company });}
  console.error(`code key check: ${company} answered ${status}`);
  // Not about the key alone: it can be the region or a permission.
  if (status === 403) {throw new HttpError(403, "CODE_KEY_NOT_ALLOWED", "the company blocked the request, the key was not saved", { company });}
  throw new HttpError(502, "CODE_KEY_CHECK_FAILED", "the company did not answer, the key was not saved", { company });
};

const SAVE = `INSERT INTO code_api_keys (user_id, company, ciphertext, nonce, last4, status, saved_at)
  SELECT $1, $2, decode($3, 'base64'), decode($4, 'base64'), $5, 'OK', $6
   WHERE EXISTS (SELECT 1 FROM connection_consents WHERE user_id = $1 AND service = $7 AND withdrawn_at IS NULL)
  ON CONFLICT (user_id, company) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, nonce = EXCLUDED.nonce, last4 = EXCLUDED.last4,
    status = 'OK', saved_at = EXCLUDED.saved_at
  RETURNING company, last4, status, saved_at`;

const saveKey = async (ctx: Ctx, company: KeyCompany): Promise<Response> => {
  const { service, shape } = COMPANIES[company];
  await requireOwnKeys(ctx);
  await requireAgentConsent(ctx, { ownFiles: false });
  await requireConnectionConsent(ctx, service);
  const { values } = await strictBody(ctx.request, { key: { kind: "str", required: true } });
  const key = String(values.key).trim();
  if (!shape.test(key)) {throw fieldError("key", "is not an API key of this company");}
  if (!await allow(ctx.deps.query, "code-key", ctx.user.id, CHECKS_PER_HOUR, ctx.now.getTime(), 1, HOUR_MINUTES)) {
    throw rateLimited(ctx.now.getTime(), "too many attempts", { reason: "TOO_MANY_ATTEMPTS", maxAttempts: CHECKS_PER_HOUR }, HOUR_MINUTES);
  }
  await checkKey(ctx, company, key);
  const own = await dataKeyOf(ctx.deps.query, ringFromEnv(ctx.env) ?? ctx.env.VAULT_MASTER_KEY, ctx.user.id, true);
  if (!own) {throw new HttpError(500, "INTERNAL", "internal error");}
  const sealed = await sealFields(own.key, own.version, aadOf(ctx.user.id, company), { key });
  // The agreement could be withdrawn while the company was asked: the row is written only while it stands.
  const row = await one(ctx.deps.query, SAVE, [ctx.user.id, company, sealed.ciphertext, sealed.nonce, key.slice(-4), ts(ctx.now), service]);
  if (!row) {
    await requireConnectionConsent(ctx, service);
    throw new HttpError(409, "CONFLICT", "the agreement changed meanwhile");
  }
  return data(200, { company: row.company, last4: row.last4, savedAt: ts(row.saved_at), status: row.status }, ctx.rid);
};

/** Deletes the key and ends the agreement for its company, then stops the runs that use it. */
const deleteKey = async (ctx: Ctx, company: KeyCompany): Promise<Response> => {
  await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q: Query) => {
    await query(q, "DELETE FROM code_api_keys WHERE user_id = $1 AND company = $2", [ctx.user.id, company]);
    await withdrawConnectionConsent(q, ctx.user.id, COMPANIES[company].service, ctx.now);
  });
  await stopOwnKeyRuns(ctx, company);
  return noContent(ctx.rid);
};

const maxCalls = (raw: string | undefined): number => (raw && /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : MAX_CALLS);

const RUN = `SELECT r.own_key, r.status = 'RESERVED' AND r.ended_at IS NULL AS going, k.status AS key_status,
    encode(k.ciphertext, 'base64') AS ciphertext, encode(k.nonce, 'base64') AS nonce
  FROM code_run_credits r LEFT JOIN code_api_keys k ON k.user_id = r.user_id AND k.company = r.own_key
  WHERE r.run_id = $1 AND r.user_id = $2`;
const COUNT = `UPDATE code_run_credits SET model_calls = model_calls + 1
  WHERE run_id = $1 AND user_id = $2 AND status = 'RESERVED' AND ended_at IS NULL AND own_key IS NOT NULL AND model_calls < $3 RETURNING model_calls`;

/**
 * POST /internal/code-runs/{id}/own-key: the user's key for one model call, counted. The proxy asks again for every call
 * it sends, a repeated one too, so a deleted key or a withdrawn agreement ends the next call.
 */
export const ownRunKey = async (ctx: Ctx, runId: string): Promise<Response> => {
  await strictBody(ctx.request, {});
  const row = await one(ctx.deps.query, RUN, [runId, ctx.user.id]);
  const company = ALL.find((item) => item === row?.own_key);
  if (!row || !company) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (row.going !== true) {throw new HttpError(409, "RUN_NOT_RESERVED", "this run is no longer going");}
  if (switchedOff(ctx.env, "OWN_CODE_KEYS_ENABLED")) {throw new HttpError(403, "FEATURE_DISABLED", "this feature is not available yet");}
  if (!row.ciphertext) {throw new HttpError(409, "CODE_KEY_DELETED", "the API key was deleted", { company });}
  if (row.key_status !== "OK") {throw new HttpError(409, "CODE_KEY_REFUSED", "the company refused this API key", { company });}
  await requireAgentConsent(ctx, { ownFiles: false });
  await requireConnectionConsent(ctx, COMPANIES[company].service);
  const own = await dataKeyOf(ctx.deps.query, ringFromEnv(ctx.env) ?? ctx.env.VAULT_MASTER_KEY, ctx.user.id, false);
  if (!own) {throw new HttpError(409, "CODE_KEY_DELETED", "the API key was deleted", { company });}
  const { key } = await openFields(own.key, aadOf(ctx.user.id, company), String(row.ciphertext), String(row.nonce));
  if (!await one(ctx.deps.query, COUNT, [runId, ctx.user.id, maxCalls(ctx.env.CODE_KEY_MAX_CALLS)])) {
    throw new HttpError(429, "CODE_KEY_CALL_LIMIT", "this run made as many model calls as it may", { company });
  }
  const answer = data(200, { key }, ctx.rid);
  answer.headers.set("cache-control", "no-store");
  return answer;
};

/** The company refused the key during a run: it is not used again until the user saves one. A key saved since the run began stays. */
export const markKeyRefused = async (ctx: Ctx, runId: string): Promise<void> => {
  await query(ctx.deps.query,
    `UPDATE code_api_keys k SET status = 'REFUSED' FROM code_run_credits r
      WHERE r.run_id = $1 AND r.user_id = $2 AND k.user_id = r.user_id AND k.company = r.own_key AND k.saved_at <= r.created_at`,
    [runId, ctx.user.id]);
};

const PATH = /^\/api\/v1\/me\/code-keys\/(ANTHROPIC|OPENAI)$/;

export const dispatchCodeKeys = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const { method } = ctx.request;
  if (method === "GET" && path === "/api/v1/me/code-keys") {return listCodeKeys(ctx);}
  const company = ALL.find((item) => item === PATH.exec(path)?.[1]);
  if (company && method === "PUT") {return saveKey(ctx, company);}
  if (company && method === "DELETE") {return deleteKey(ctx, company);}
  return null;
};

