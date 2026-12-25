import { outside } from "./outside.ts";
import { requireAgentConsent } from "./agent-consent.ts";
import { runModelCostCoveredBy } from "./credit-multiplier.ts";
import { query } from "./db.ts";
import { HttpError } from "./http.ts";
import { asJsonObject } from "./json.ts";
import type { Ctx } from "./types.ts";

/** What a call about a run key needs: the hourly job has no request and no user. */
export type KeyCtx = Pick<Ctx, "env" | "deps">;

const DEFAULT_ORIGIN = "https://openrouter.ai";

const origin = (ctx: KeyCtx): string => (ctx.env.OPENROUTER_API_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, "");

/** OpenRouter's key endpoints. */
const keyApi = (ctx: { deps: { fetch?: typeof fetch } }): typeof fetch => outside(ctx.deps.fetch ?? fetch, "modelKey", "MODEL_KEY_ERROR");

/** Keys under this guardrail reach only the providers it lists; it is set up on the OpenRouter account. */
const PROJECT_GUARDRAIL = "push-project-runs";
const PROJECT_PROVIDERS = ["anthropic"];

/** The workflow picks its own requests, so only the key itself can hold a project run to the promised provider. */
const pinProjectKey = async (ctx: Ctx, provisioning: string, hash: string): Promise<void> => {
  const call = keyApi(ctx);
  const headers = { authorization: `Bearer ${provisioning}`, "content-type": "application/json" };
  const listed = await call(`${origin(ctx)}/api/v1/guardrails`, { headers });
  const guardrails = listed.ok ? asJsonObject(await listed.json()).data : [];
  const guardrail = (Array.isArray(guardrails) ? guardrails : []).map(asJsonObject).find((item) =>
    item.name === PROJECT_GUARDRAIL && JSON.stringify(item.allowed_providers) === JSON.stringify(PROJECT_PROVIDERS));
  const assigned = guardrail && await call(`${origin(ctx)}/api/v1/guardrails/${encodeURIComponent(String(guardrail.id))}/assignments/keys`, {
    method: "POST", headers, body: JSON.stringify({ key_hashes: [hash] }),
  });
  if (!assigned || !assigned.ok) {throw new HttpError(502, "MODEL_KEY_ERROR", "could not issue a run key");}
};

/**
 * Issues a per-run OpenRouter key capped in USD: the model cost the reserved micro-credits pay
 * for at RUN_MODEL_MULTIPLIER (PRO 12M micro = $4.00). `store` keeps the hash with the run.
 */
export const issueRunKey = async (ctx: Ctx, runId: string, amountMicro: bigint, store: (hash: string) => Promise<void>, kind: "code" | "project" = "code"): Promise<{ key: string; hash: string }> => {
  // Every request of a run goes out with this key, so no key means nothing is sent.
  await requireAgentConsent(ctx, { ownFiles: false });
  const provisioning = ctx.env.OPENROUTER_PROVISIONING_KEY;
  if (!provisioning) {throw new HttpError(503, "NOT_CONFIGURED", "the credit path is not configured");}
  const limit = Number(runModelCostCoveredBy(amountMicro)) / 1_000_000;
  const res = await keyApi(ctx)(`${origin(ctx)}/api/v1/keys`, {
    method: "POST",
    headers: { authorization: `Bearer ${provisioning}`, "content-type": "application/json" },
    body: JSON.stringify({ name: `push-run-${runId}`, limit }),
  });
  if (!res.ok) {throw new HttpError(502, "MODEL_KEY_ERROR", "could not issue a run key");}
  const body = asJsonObject(await res.json());
  const key = String(body.key ?? "");
  const hash = String(asJsonObject(body.data).hash ?? "");
  if (!key || !hash) {throw new HttpError(502, "MODEL_KEY_ERROR", "could not issue a run key");}
  // The caller takes the key back when this or anything after it fails.
  await store(hash);
  if (kind === "project") {await pinProjectKey(ctx, provisioning, hash);}
  // Taken back before the hash was stored: stopRunKeys did not find this key. Taken back later: it does.
  await requireAgentConsent(ctx, { ownFiles: false });
  return { key, hash };
};

/** Turns a key off. Unlike a deleted key it still tells what it spent, so the run can be charged. */
export const disableRunKey = async (ctx: KeyCtx, hash: string): Promise<boolean> => {
  const provisioning = ctx.env.OPENROUTER_PROVISIONING_KEY;
  if (!provisioning) {return false;}
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await keyApi(ctx)(`${origin(ctx)}/api/v1/keys/${encodeURIComponent(hash)}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${provisioning}`, "content-type": "application/json" },
      body: JSON.stringify({ disabled: true }),
    }).catch(() => null);
    if (res && (res.ok || res.status === 404)) {return true;}
  }
  return false;
};

const LIVE_KEYS = `SELECT managed_key_hash AS hash FROM code_run_credits WHERE user_id = $1 AND status = 'RESERVED' AND managed_key_hash <> '' AND NOT key_revoked
  UNION ALL SELECT managed_key_hash FROM project_run_credits WHERE user_id = $1 AND status = 'RESERVED' AND managed_key_hash <> '' AND NOT key_revoked`;

/** The user took the AI transfer agreement back: a run that is going cannot send anything more. */
export const stopRunKeys = async (ctx: Ctx): Promise<void> => {
  const { rows } = await query(ctx.deps.query, LIVE_KEYS, [ctx.user.id]);
  const stopped = await Promise.all(rows.map((row) => disableRunKey(ctx, String(row.hash))));
  const left = stopped.filter((ok) => !ok).length;
  if (left > 0) {console.error(`consent: ${left} run keys could not be turned off`);}
};

/** Deletes a run key once its spend is charged or not needed. A missing key counts as revoked. */
export const revokeRunKey = async (ctx: KeyCtx, hash: string): Promise<boolean> => {
  const provisioning = ctx.env.OPENROUTER_PROVISIONING_KEY;
  if (!provisioning) {return false;}
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await keyApi(ctx)(`${origin(ctx)}/api/v1/keys/${encodeURIComponent(hash)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${provisioning}` },
    });
    if (res.ok || res.status === 204 || res.status === 404) {return true;}
  }
  return false;
};

/** What a run key has spent so far, in micro-USD (rounded up), or null when OpenRouter does not answer. */
export const runKeyUsageMicro = async (ctx: KeyCtx, hash: string): Promise<bigint | null> => {
  const provisioning = ctx.env.OPENROUTER_PROVISIONING_KEY;
  if (!provisioning) {return null;}
  const res = await keyApi(ctx)(`${origin(ctx)}/api/v1/keys/${encodeURIComponent(hash)}`, {
    headers: { authorization: `Bearer ${provisioning}` },
  });
  if (!res.ok) {return null;}
  const usage = Number(asJsonObject(asJsonObject(await res.json()).data).usage);
  if (!Number.isFinite(usage) || usage < 0) {return null;}
  return BigInt(Math.ceil(usage * 1_000_000));
};
