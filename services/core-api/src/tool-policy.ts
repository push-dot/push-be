export type ToolDecision = "EXECUTE" | "ASK";

export type ToolPolicy = {
  decisions: Record<string, Record<string, ToolDecision>>;
  alwaysAsk: Array<string>;
  browserSubmit: Array<string>;
  readOnlyCoreRefusesWrites: boolean;
  vectors: Array<{ mode: string; tier: string; decision: ToolDecision }>;
};

// An unknown mode or tier fails closed: the caller asks before acting.
export const decideTool = (mode: string, tier: string, policy: ToolPolicy): ToolDecision =>
  policy.decisions[mode]?.[tier] ?? "ASK";