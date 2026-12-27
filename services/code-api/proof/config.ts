import { opencodeConfig } from "../src/agent-config.ts";

/** A model id OpenCode's config already declares. The proof points this provider at the stub. */
export const PROOF_MODEL = "deepseek/deepseek-v4.1-flash-1017";

interface ProofOptions { apiKey: string; baseURL?: string }

interface ProofConfig {
  model: string;
  small_model?: string;
  enabled_providers?: Array<string>;
  provider: { push: { options: ProofOptions } };
}

/** The run config, with the provider aimed at a stub on this machine. The key is not a real one. */
export function proofConfig(baseURL: string): string {
  const config = JSON.parse(opencodeConfig(PROOF_MODEL)) as ProofConfig;
  config.provider.push.options.baseURL = baseURL;
  config.provider.push.options.apiKey = "stub";
  config.small_model = config.model;
  config.enabled_providers = ["push"];
  return JSON.stringify(config);
}
