import { HttpError } from "./http.ts";
import { asJsonObject } from "./json.ts";
import type { Ctx } from "./types.ts";

const DEFAULT_ORIGIN = "https://openrouter.ai";

const origin = (ctx: Ctx): string => (ctx.env.OPENROUTER_API_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, "");

/**
 * Issues a per-run OpenRouter key capped in USD. The design gives the cap in micro-credits
 * and does not fix a credit-to-dollar rate, so the cap defaults conservatively to
 * `amountMicro / 1_000_000` dollars (12 for PRO, 15 for ULTRA, 1.8 for FREE), well above
 * the §6 estimate of about $2.8 per run.
 */
export const issueRunKey = async (ctx: Ctx, runId: string, amountMicro: bigint): Promise<{ key: string; hash: string }> => {
  const provisioning = ctx.env.OPENROUTER_PROVISIONING_KEY;
  if (!provisioning) {throw new HttpError(503, "NOT_CONFIGURED", "the credit path is not configured");}
  const limit = Number(amountMicro) / 1_000_000;
  const res = await (ctx.deps.fetch ?? fetch)(`${origin(ctx)}/api/v1/keys`, {
    method: "POST",
    headers: { authorization: `Bearer ${provisioning}`, "content-type": "application/json" },
    body: JSON.stringify({ name: `push-run-${runId}`, limit }),
  });
  if (!res.ok) {throw new HttpError(502, "MODEL_KEY_ERROR", "could not issue a run key");}
  const body = asJsonObject(await res.json());
  const key = String(body.key ?? "");
  const hash = String(asJsonObject(body.data).hash ?? "");
  if (!key || !hash) {throw new HttpError(502, "MODEL_KEY_ERROR", "could not issue a run key");}
  return { key, hash };
};

/** Revokes a run key after the workflow completes. A missing key counts as revoked. */
export const revokeRunKey = async (ctx: Ctx, hash: string): Promise<boolean> => {
  const provisioning = ctx.env.OPENROUTER_PROVISIONING_KEY;
  if (!provisioning) {return false;}
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await (ctx.deps.fetch ?? fetch)(`${origin(ctx)}/api/v1/keys/${encodeURIComponent(hash)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${provisioning}` },
    });
    if (res.ok || res.status === 204 || res.status === 404) {return true;}
  }
  return false;
};

/** What a run key has spent so far, in micro-USD (rounded up), or null when OpenRouter does not answer. */
export const runKeyUsageMicro = async (ctx: Ctx, hash: string): Promise<bigint | null> => {
  const provisioning = ctx.env.OPENROUTER_PROVISIONING_KEY;
  if (!provisioning) {return null;}
  const res = await (ctx.deps.fetch ?? fetch)(`${origin(ctx)}/api/v1/keys/${encodeURIComponent(hash)}`, {
    headers: { authorization: `Bearer ${provisioning}` },
  });
  if (!res.ok) {return null;}
  const usage = Number(asJsonObject(asJsonObject(await res.json()).data).usage);
  if (!Number.isFinite(usage) || usage < 0) {return null;}
  return BigInt(Math.ceil(usage * 1_000_000));
};
