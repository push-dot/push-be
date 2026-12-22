import type { Ctx } from "./types.ts";

/** The origin providers call back on. Staging sits behind the gateway, so it sets this. */
export const callbackOrigin = (ctx: Ctx): string => {
  const configured = (ctx.env.OAUTH_CALLBACK_ORIGIN ?? "").trim().replace(/\/+$/, "");
  return configured.startsWith("https://") ? configured : ctx.url.origin;
};
