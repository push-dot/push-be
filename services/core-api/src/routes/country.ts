import { TERMS_1_5, terms15Apply } from "../../../code-api/src/terms.ts";
import { COUNTRIES } from "../countries.ts";
import { one, query } from "../db.ts";
import { HttpError, fieldError } from "../http.ts";
import type { Ctx } from "../types.ts";

const HAS_LOGIN = `SELECT 1 AS ok FROM users u WHERE u.id = $1 AND (u.provider IN ('apple', 'google')
  OR EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id AND i.provider IN ('apple', 'google')))`;
const SET_COUNTRY = "UPDATE users SET country = $2 WHERE id = $1";

/** The country a person picked instead of a phone number. Only under terms 1.5, and only for an account that Apple or Google vouches for. */
export const countryOf = async (ctx: Ctx, value: unknown, termsVersion: string | null): Promise<string> => {
  if (typeof value !== "string" || !COUNTRIES.has(value)) {throw fieldError("country", "must be an ISO 3166 country code");}
  if (!terms15Apply(TERMS_1_5, ctx.env, ctx.now) || !(await one(ctx.deps.query, HAS_LOGIN, [ctx.user.id]))) {
    throw new HttpError(403, "PHONE_REQUIRED", "verify a phone number first");
  }
  if (!terms15Apply(termsVersion, ctx.env, ctx.now)) {throw new HttpError(403, "TERMS_REQUIRED", "agree to the current terms first");}
  return value;
};

export const saveCountry = async (ctx: Ctx, country: string): Promise<void> => {
  await query(ctx.deps.query, SET_COUNTRY, [ctx.user.id, country]);
};
