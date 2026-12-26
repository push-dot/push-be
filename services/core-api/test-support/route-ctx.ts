import type { CoreEnv, Deps } from "../src/handler.ts";
import type { Ctx } from "../src/types.ts";

/** A context for a function a route calls, with no request behind it. */
export const routeCtx = (deps: Deps, env: CoreEnv = {}, userId = ""): Ctx => {
  const url = new URL("https://core.example/");
  return {
    request: new Request(url), env, deps, rid: "rid", url, now: new Date(),
    user: {
      id: userId, displayName: "test", locale: "ko", email: "", provider: "test", plan: "FREE", subscriptionStatus: "NONE",
      stripeCustomerId: null, periodEndsAt: null, createdAt: "", accountType: "PERSONAL", companyId: null, companyRole: null,
    },
  };
};
