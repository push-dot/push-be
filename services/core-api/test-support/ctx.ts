import type { Ctx, Deps } from "../src/types.ts";

/** A signed-in request with these env values and dependencies, for calling one function. */
export const ctxWith = (env: Ctx["env"], deps: Partial<Deps>): Ctx => ({
  request: new Request("https://core.test/api/v1/x", { method: "POST" }),
  url: new URL("https://core.test/api/v1/x"),
  env,
  deps: { query: async () => ({ rows: [], rowCount: 0 }), ...deps },
  rid: "r",
  now: new Date(),
  user: {
    id: "u", displayName: "u", locale: "ko", email: "u@test.invalid", provider: "test", plan: "FREE",
    subscriptionStatus: "NONE", stripeCustomerId: null, periodEndsAt: null, createdAt: "",
    accountType: "PERSONAL", companyId: null, companyRole: null,
  },
});
