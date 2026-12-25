import type { Ctx } from "../types.ts";
import { googleStatus, googleDisconnect, googleConnect, googleCallback, googleComplete } from "./google-account.ts";
import { googleSync } from "./google-sync.ts";
import { googleMessages, googleMessage, googleLinkMessage } from "./google-mail.ts";
import { googleEvents, googleCreateEvent } from "./google-calendar.ts";

export const isGoogleCallback = (method: string, path: string): boolean =>
  method === "GET" && path === "/api/v1/integrations/google/callback";

export const dispatchIntegrations = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  const base = "/api/v1/integrations/google";
  if (path === base && method === "GET") {return googleStatus(ctx);}
  if (path === base && method === "DELETE") {return googleDisconnect(ctx);}
  if (path === base + "/connect" && method === "POST") {return googleConnect(ctx);}
  if (isGoogleCallback(method, path)) {return googleCallback(ctx);}
  if (path === base + "/complete" && method === "POST") {return googleComplete(ctx);}
  if (path === base + "/sync" && method === "POST") {return googleSync(ctx);}
  if (path === base + "/messages" && method === "GET") {return googleMessages(ctx);}
  if (path === base + "/events" && method === "GET") {return googleEvents(ctx);}
  if (path === base + "/events" && method === "POST") {return googleCreateEvent(ctx);}
  const message = path.match(/^\/api\/v1\/integrations\/google\/messages\/([^/]+)$/);
  if (message && method === "GET") {return googleMessage(ctx, message[1]);}
  const link = path.match(/^\/api\/v1\/integrations\/google\/messages\/([^/]+)\/link$/);
  if (link && method === "POST") {return googleLinkMessage(ctx, link[1]);}
  return null;
};
