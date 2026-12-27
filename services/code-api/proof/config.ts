import { opencodeConfig } from "../src/agent-config.ts";
import { isJsonObject } from "../src/http.ts";

/** A model id OpenCode's config already declares. The proof points this provider at the stub. */
export const PROOF_MODEL = "deepseek/deepseek-v4.1-flash-1017";

/** The run config, with the provider aimed at a stub on this machine. The key is not a real one. */
export function proofConfig(baseURL: string): string {
  const raw: unknown = JSON.parse(opencodeConfig(PROOF_MODEL));
  if (!isJsonObject(raw) || typeof raw.model !== "string" || !isJsonObject(raw.provider)) {
    throw new Error("the OpenCode config has no provider");
  }
  const push = raw.provider.push;
  if (!isJsonObject(push) || !isJsonObject(push.options)) {
    throw new Error("the OpenCode config has no provider");
  }
  push.options.baseURL = baseURL;
  push.options.apiKey = "stub";
  raw.small_model = raw.model;
  raw.enabled_providers = ["push"];
  return JSON.stringify(raw);
}
