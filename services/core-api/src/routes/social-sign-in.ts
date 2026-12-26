import { one } from "../db.ts";
import type { Row } from "../db.ts";
import { HttpError, asBool, data } from "../http.ts";
import type { Ctx } from "../types.ts";
import { clearDeletion, issue } from "./auth-session.ts";
import { createSocialAccount } from "./phone-auth.ts";
import { fillProviderProfile } from "./provider-profile.ts";
import { signedInState } from "./signed-in-state.ts";

// A provider sign-in of an account, and the account type it has to match.

export const emailTaken = (row: Row): HttpError => {
  const employer = asBool(row.is_employer);
  const accountType = employer ? "EMPLOYER" : "PERSONAL";
  const message = employer
    ? "이 이메일로 가입한 기업 계정이 있어요"
    : "이 이메일로 가입한 개인 계정이 있어요";
  return new HttpError(409, "EMAIL_TAKEN", message, { accountType });
};

export const accountLabel = (row: Row): "PERSONAL" | "EMPLOYER" =>
  asBool(row.is_employer) ? "EMPLOYER" : "PERSONAL";

export const IDENTITY_USER = "SELECT u.id, u.is_employer FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = $1 AND i.provider_subject = $2";

export const BY_PROVIDER = "SELECT id, is_employer FROM users WHERE provider = $1 AND provider_subject = $2";

export const completePersonalSocial = async (ctx: Ctx, rec: Row, profilePublic?: boolean): Promise<Response> => {
  const provider = String(rec.provider ?? "");
  const subject = String(rec.provider_subject ?? "");
  const wanted = rec.account_type === "EMPLOYER" ? "EMPLOYER" : "PERSONAL";
  const found = await one(ctx.deps.query, IDENTITY_USER, [provider, subject])
    ?? await one(ctx.deps.query, BY_PROVIDER, [provider, subject]);
  const profile = { name: String(rec.display_name ?? ""), picture: rec.picture_url ? String(rec.picture_url) : null };
  if (found) {
    if (accountLabel(found) !== wanted) {throw emailTaken(found);}
    const userId = String(found.id);
    await clearDeletion(ctx, userId);
    await fillProviderProfile(ctx, userId, profile);
    const tokens = await issue(ctx, userId);
    return data(200, { ...tokens, ...await signedInState(ctx, userId) }, ctx.rid);
  }
  const rawEmail = (rec.email === null || rec.email === undefined) || String(rec.email).trim() === "" ? null : String(rec.email).trim().toLowerCase();
  const verified = asBool(rec.email_verified) && (rawEmail !== null && rawEmail !== undefined);
  if (provider !== "apple" && !verified) {throw new HttpError(400, "EMAIL_NOT_VERIFIED", "email is not verified");}
  const res = await createSocialAccount(ctx, { provider, subject, email: verified ? rawEmail : null, name: profile.name }, profilePublic);
  const created = await one(ctx.deps.query, IDENTITY_USER, [provider, subject]);
  // The name went in with the account; only the photo is left.
  if (created) {await fillProviderProfile(ctx, String(created.id), { ...profile, name: "" });}
  return res;
};
