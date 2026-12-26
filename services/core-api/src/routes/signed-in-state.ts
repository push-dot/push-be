import { errorForLog } from "../error-log.ts";
import type { Ctx } from "../types.ts";
import { USER_BY_ID, USER_BY_ID_BASE, userBy, userFrom } from "./auth-session.ts";
import { currentAccess } from "./bot-access.ts";
import { termsState } from "./consents.ts";

/** What the app would ask right after a sign-in step: GET me/consents (terms) and GET me/bot-access, both null for a
 *  company account. Read after the step is saved; a failed read leaves the fields out, so the app asks as before. */
export const signedInState = async (ctx: Ctx, userId: string) => {
  try {
    const row = await userBy(ctx, USER_BY_ID, USER_BY_ID_BASE, [userId]);
    if (!row) {throw new Error("account not found");}
    const inner = { ...ctx, user: userFrom(row) };
    if (inner.user.accountType === "EMPLOYER") {return { terms: null, botAccess: null };}
    const [terms, botAccess] = await Promise.all([termsState(inner), currentAccess(inner)]);
    return { terms, botAccess };
  } catch (error) {
    console.error(`sign-in state not read: ${errorForLog(error)}`);
    return {};
  }
};
