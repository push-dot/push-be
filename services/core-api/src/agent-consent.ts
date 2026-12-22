import { one } from "./db.ts";
import { HttpError, asBool } from "./http.ts";
import type { Ctx } from "./types.ts";

const AGENT_CONSENT = "SELECT COALESCE((SELECT ai_transfer_at IS NOT NULL FROM user_consents WHERE user_id = $1), false) AND ($2::boolean OR COALESCE((SELECT allow_ai_read_my_files FROM user_settings WHERE user_id = $1), true)) AS reference_data";

/**
 * The AI transfer agreement, asked before a job is queued. The AI service asks again before each request
 * (services/ai app/framework/permit.py). `ownFiles` false: a company's Bot or Push Code, where the switch for the user's
 * own files does not apply.
 */
export const requireAgentConsent = async (ctx: Ctx, { ownFiles = true } = {}): Promise<void> => {
  const row = await one(ctx.deps.query, AGENT_CONSENT, [ctx.user.id, !ownFiles]);
  if (!asBool(row?.reference_data)) {
    throw new HttpError(403, "CONSENT_REQUIRED", "AI overseas transfer acknowledgment is required");
  }
};
