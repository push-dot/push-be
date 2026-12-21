// OpenRouter provider pins for Code, the privacy policy's overseas-transfer list: US providers that do not train on
// requests. Same rule as services/ai plan_levers.py _US_PROVIDERS. A prefix ending in "/" covers its family.
export const CODE_PROVIDERS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["deepseek/deepseek-v4.1-flash-1017", ["together", "fireworks", "novita"]],
  ["anthropic/", ["anthropic"]],
  ["openai/", ["openai"]],
];

/** The pin for a Code model id, or null when the model is not approved. Strips OpenRouter's ":online" suffix. */
export function providerFor(model: string): { only: Array<string>; allow_fallbacks: false; data_collection: "deny" } | null {
  const base = model.endsWith(":online") ? model.slice(0, -":online".length) : model;
  for (const [name, only] of CODE_PROVIDERS) {
    if (base === name || (name.endsWith("/") && base.startsWith(name))) {
      return { only: [...only], allow_fallbacks: false, data_collection: "deny" };
    }
  }
  return null;
}