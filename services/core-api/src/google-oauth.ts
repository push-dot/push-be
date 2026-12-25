import { outside } from "./outside.ts";
import { HttpError, withTrace } from "./http.ts";
import { asJsonObject } from "./json.ts";
import type { JsonObject } from "./json.ts";
import type { Ctx } from "./types.ts";

export type Tokens = { accessToken: string; refreshToken: string; expiresIn: number; scope: string };

const objectOf = (value: unknown): JsonObject => asJsonObject(value);

/** The refresh token is revoked or expired: retrying cannot help, the user must reconnect (O-210). */
export class InvalidGrant extends Error {}

/** Google's OAuth token endpoint, used by Calendar/Gmail and by the Drive connection. */
export const tokenRequest = async (ctx: Ctx, form: Record<string, string>): Promise<Tokens> => {
  const http = withTrace(ctx.traceId ?? ctx.rid, outside(ctx.deps.fetch ?? fetch, "google"));
  const res = await http("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  const body = objectOf(await res.json().catch(() => ({})));
  if (body.error === "invalid_grant") {throw new InvalidGrant();}
  if (res.status !== 200 || !body.access_token) {
    // 429 or 5xx here is Google's fault, not ours.
    throw new HttpError(502, "PROVIDER_ERROR", `google token request failed: status ${res.status}`);
  }
  return {
    accessToken: String(body.access_token),
    refreshToken: String(body.refresh_token ?? ""),
    expiresIn: Number(body.expires_in ?? 0),
    scope: String(body.scope ?? ""),
  };
};