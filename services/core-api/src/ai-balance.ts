import { asJsonObject } from "./json.ts";
import type { CoreEnv } from "./types.ts";

type Reading = { usd: number } | { error: string };

/** Only a management key may read the credit of the account; the AI host has none, so Core reads it. */
const readBalance = async (env: CoreEnv, http: typeof fetch): Promise<Reading> => {
  const key = env.OPENROUTER_PROVISIONING_KEY?.trim();
  if (!key) {return { error: "no management key in Core" };}
  try {
    const res = await http("https://openrouter.ai/api/v1/credits", {
      headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 200) {return { error: `OpenRouter answered ${res.status}` };}
    const { total_credits: bought, total_usage: used } = asJsonObject(asJsonObject(await res.json()).data);
    if (typeof bought !== "number" || typeof used !== "number") {return { error: "OpenRouter answered without a balance" };}
    return { usd: Math.round((bought - used) * 100) / 100 };
  } catch (error) {
    return { error: error instanceof Error ? error.name : "unknown error" };
  }
};

/** Hourly: hands the balance, or why there is none, to the dispatcher, which alerts the operators (services/ai queue/alerts.py). */
export const reportAiBalance = async (env: CoreEnv, http: typeof fetch = fetch): Promise<void> => {
  const origin = (env.DISPATCH_ORIGIN ?? "").trim().replace(/\/+$/, "");
  if (!origin || !env.DISPATCH_SECRET) {return;}
  const res = await http(`${origin}/internal/ai-balance`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-push-dispatch-secret": env.DISPATCH_SECRET },
    body: JSON.stringify(await readBalance(env, http)),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {throw new Error(`dispatcher answered ${res.status}`);}
};
