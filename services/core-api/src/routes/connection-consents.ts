import { strictBody } from "../body.ts";
import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { HttpError, data, fieldError } from "../http.ts";
import { requireOwnKeys } from "../own-keys-access.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";

export type ConnectionService = "calendar" | "drive" | "notion" | "anthropic" | "openai";

/**
 * The wording of the consent shown before a connection. It names the AI providers the material goes to
 * (services/ai domain/connection_providers.py). A new wording is a new version, and its migration ends the old rows.
 */
export const CONNECTION_CONSENT_VERSION = "1.0";
const PATH = /^\/api\/v1\/me\/consents\/connections\/(calendar|drive|notion|anthropic|openai)$/;
const LIVE = "SELECT version, language, agreed_at FROM connection_consents WHERE user_id = $1 AND service = $2 AND withdrawn_at IS NULL";

const live = (ctx: Ctx, service: ConnectionService) => one(ctx.deps.query, LIVE, [ctx.user.id, service]);

/** The two fields every connection status carries. */
export const consentStatus = async (ctx: Ctx, service: ConnectionService) =>
  ({ consentRequired: (await live(ctx, service)) === null, consentVersion: CONNECTION_CONSENT_VERSION });

/** Before an OAuth link is given and before anything is read from the service. */
export const requireConnectionConsent = async (ctx: Ctx, service: ConnectionService): Promise<void> => {
  if (await live(ctx, service)) {return;}
  throw new HttpError(403, "CONNECTION_CONSENT_REQUIRED", "agree to this connection first",
    { service, version: CONNECTION_CONSENT_VERSION });
};

/** Disconnecting is withdrawing. The row stays as the record; connecting again needs a new one. */
export const withdrawConnectionConsent = async (q: Query, userId: string, service: ConnectionService, now: Date): Promise<void> => {
  await query(q, "UPDATE connection_consents SET withdrawn_at = $3 WHERE user_id = $1 AND service = $2 AND withdrawn_at IS NULL",
    [userId, service, ts(now)]);
};

const isService = (value: string): value is ConnectionService => ["calendar", "drive", "notion", "anthropic", "openai"].includes(value);

export const dispatchConnectionConsents = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const service = PATH.exec(path)?.[1] ?? "";
  if (ctx.request.method !== "PUT" || !isService(service)) {return null;}
  if (service === "anthropic" || service === "openai") {await requireOwnKeys(ctx);}
  const { values } = await strictBody(ctx.request, {
    version: { kind: "str", required: true },
    language: { kind: "str", required: true },
  });
  if (values.version !== CONNECTION_CONSENT_VERSION) {throw fieldError("version", `must be ${CONNECTION_CONSENT_VERSION}`);}
  if (values.language !== "ko" && values.language !== "en") {throw fieldError("language", "must be ko or en");}
  // The first agreement is the record: agreeing again changes neither its time nor its language.
  await query(ctx.deps.query,
    `INSERT INTO connection_consents (id, user_id, service, version, language, agreed_at) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (user_id, service) WHERE withdrawn_at IS NULL DO NOTHING`,
    [crypto.randomUUID(), ctx.user.id, service, values.version, values.language, ts(ctx.now)]);
  const row = await live(ctx, service);
  if (!row) {throw new HttpError(409, "CONFLICT", "the consent was withdrawn meanwhile");}
  return data(200, { service, version: String(row.version), language: String(row.language), agreedAt: ts(row.agreed_at) }, ctx.rid);
};
