import type { Ctx } from "./types.ts";

export type CallbackService = "google" | "notion" | "github_app" | "github_login" | "apple";

/**
 * The origin a provider calls back on. A service named in OAUTH_CALLBACK_SERVICES (unset: google) returns to
 * OAUTH_CALLBACK_ORIGIN, the others to the host of the request. Every address must be entered at the provider first.
 */
export const callbackOrigin = (ctx: Ctx, service: CallbackService): string => {
  const listed = (ctx.env.OAUTH_CALLBACK_SERVICES ?? "google").split(",").some((name) => name.trim() === service);
  const configured = (ctx.env.OAUTH_CALLBACK_ORIGIN ?? "").trim().replace(/\/+$/, "");
  return listed && configured.startsWith("https://") ? configured : ctx.url.origin;
};
