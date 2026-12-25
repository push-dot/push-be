import type { Ctx } from "./types.ts";

/** The origin Google calls back on. Other providers return to the host of the request. */
export const callbackOrigin = (ctx: Ctx): string => {
  const configured = (ctx.env.OAUTH_CALLBACK_ORIGIN ?? "").trim().replace(/\/+$/, "");
  return configured.startsWith("https://") ? configured : ctx.url.origin;
};
