import { isUnique, one, query } from "../db.ts";
import { HttpError, data } from "../http.ts";
import { termsValid } from "../terms-versions.ts";
import type { Ctx } from "../types.ts";
import { revokeAll, userById } from "./auth.ts";
import { bindIdentity, checkPhoneCode, codeOf, consumePhoneCode, hasSocial, phoneOf, taken } from "./phone-auth.ts";
import { MAIL_COOLDOWN_SEC, checkMailCode, emailOf, sendMailCode } from "./mail-code.ts";
import { countryOf, saveCountry } from "./country.ts";
import { readObject } from "./recruiting-shared.ts";
import { signedInState } from "./signed-in-state.ts";

// Where an employer reaches a personal applicant: a phone checked by SMS and an email checked by a mail code.
const CONTACT_PATH = "/api/v1/me/contact";
const COUNTRY_PATH = "/api/v1/me/contact/country";
const PHONE_PATH = "/api/v1/me/contact/phone";
const EMAIL_SEND_PATH = "/api/v1/me/contact/email/send";
const EMAIL_PATH = "/api/v1/me/contact/email";
const CONTACT = "SELECT phone, contact_email, email, email_verified_at FROM users WHERE id = $1";
const BY_PHONE = "SELECT id FROM users WHERE phone = $1 AND is_employer = false";
const SET_PHONE = "UPDATE users SET phone = $2 WHERE id = $1";
const SET_EMAIL = "UPDATE users SET contact_email = $2, contact_email_verified_at = $3 WHERE id = $1";

// The other account keeps its own rows; the caller gets a copy of each live document (latest version) and file.
const COPY_DOCUMENTS = `WITH d AS (
    SELECT x.id, x.title, x.kind, x.template, x.language, x.latest_version_id, gen_random_uuid() AS nid, gen_random_uuid() AS vid
    FROM documents x WHERE x.user_id = $1 AND x.status <> 'ARCHIVED' AND x.latest_version_id IS NOT NULL
  ), docs AS (
    INSERT INTO documents (id, user_id, revision, application_id, title, kind, template, language, status, latest_version_id, finalized_version_id, created_at, updated_at)
    SELECT d.nid, $2, 1, NULL, d.title, d.kind, d.template, d.language, 'DRAFT', d.vid, NULL, $3, $3 FROM d RETURNING id
  ), vers AS (
    INSERT INTO document_versions (id, user_id, document_id, application_id, number, content, blocks, change_note, quality, created_at)
    SELECT d.vid, $2, d.nid, NULL, 1, v.content, v.blocks, '', v.quality, $3 FROM d JOIN document_versions v ON v.id = d.latest_version_id
  ), files AS (
    INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, created_at, page_count, origin, object_key, doc_kind, original_removed, masked_kinds, text_quality, ocr_text)
    SELECT gen_random_uuid(), $2, s.file_name, s.mime_type, s.size, s.sha256, s.path, s.status, $3, s.page_count, s.origin, s.object_key, s.doc_kind, s.original_removed, s.masked_kinds, s.text_quality, s.ocr_text
    FROM sources s WHERE s.user_id = $1 RETURNING id
  )
  SELECT (SELECT count(*) FROM docs) AS documents, (SELECT count(*) FROM files) AS files`;
const RELEASE_PHONE = "UPDATE users SET phone = NULL WHERE id = $1 AND phone = $2";
const DROP_PHONE_LOGIN = "DELETE FROM user_identities WHERE user_id = $1 AND provider = 'phone' AND provider_subject = $2";
const MARK_DELETED = "UPDATE users SET deletion_requested_at = $2 WHERE id = $1";
const DROP_OLD_PHONE_LOGINS = "DELETE FROM user_identities WHERE user_id = $1 AND provider = 'phone' AND provider_subject <> $2";

const DROP_EMAIL = "UPDATE users SET contact_email = NULL, contact_email_verified_at = NULL WHERE id = $1";
const DROP_EMAIL_CODES = "DELETE FROM contact_email_codes WHERE user_id = $1 AND purpose = 'CONTACT' AND sent_at <= $2";
// A code inside the resend cooldown keeps its row, or a delete would skip the wait; the address goes and the code closes.
const BLANK_EMAIL_CODES = "UPDATE contact_email_codes SET email = '', consumed_at = $2 WHERE user_id = $1 AND purpose = 'CONTACT'";
// An account made by phone keeps the number in provider_subject too; its oldest other login takes that place.
const DROP_PHONE = `WITH other AS (
    SELECT i.provider, i.provider_subject FROM user_identities i WHERE i.user_id = $1 AND i.provider <> 'phone'
      AND NOT EXISTS (SELECT 1 FROM users x WHERE x.id <> $1 AND x.provider = i.provider AND x.provider_subject = i.provider_subject)
    ORDER BY i.created_at, i.provider LIMIT 1)
  UPDATE users u SET phone = NULL,
    provider = CASE WHEN u.provider = 'phone' THEN (SELECT provider FROM other) ELSE u.provider END,
    provider_subject = CASE WHEN u.provider = 'phone' THEN (SELECT provider_subject FROM other) ELSE u.provider_subject END
  WHERE u.id = $1 AND (u.provider <> 'phone' OR EXISTS (SELECT 1 FROM other)) RETURNING u.id`;
const DROP_PHONE_LOGINS = "DELETE FROM user_identities WHERE user_id = $1 AND provider = 'phone'";

const text = (value: unknown): string | null => (value === null || value === undefined || value === "" ? null : String(value));

const personal = (ctx: Ctx): void => {
  if (ctx.user.accountType === "EMPLOYER") {throw new HttpError(403, "FORBIDDEN", "contact is for personal accounts");}
};

const contactOf = async (ctx: Ctx) => {
  const row = await one(ctx.deps.query, CONTACT, [ctx.user.id]);
  const login = text(row?.email);
  return {
    phone: text(row?.phone),
    email: text(row?.contact_email),
    loginEmail: login && row?.email_verified_at ? login : null,
  };
};

/** Missing parts of the contact an apply needs, in a fixed order. */
export const missingContact = async (ctx: Ctx): Promise<Array<"PHONE" | "EMAIL">> => {
  const { phone, email } = await contactOf(ctx);
  return [...(phone ? [] : ["PHONE" as const]), ...(email ? [] : ["EMAIL" as const])];
};

const getContact = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  return data(200, await contactOf(ctx), ctx.rid);
};

const setPhone = async (ctx: Ctx, phone: string): Promise<void> => {
  try {
    await query(ctx.deps.query, SET_PHONE, [ctx.user.id, phone]);
  } catch (error) {
    if (!isUnique(error)) {throw error;}
    throw taken("phone");
  }
  await query(ctx.deps.query, DROP_OLD_PHONE_LOGINS, [ctx.user.id, phone]);
  await bindIdentity(ctx, ctx.user.id, "phone", phone);
};

/**
 * Taken numbers are found only after the code checks out, so the response never says whether a number is
 * registered. Then 409 PHONE_TAKEN leaves the code open; the same code again with moveDocuments moves the number
 * (and its phone login) to this account. Documents and files are copied too only when the other account logs in
 * by phone alone (details.canMoveDocuments); that account then has no login left, so it is deleted as DELETE /me does.
 */
const verifyPhone = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const body = await readObject(ctx.request);
  // The phone step is open before the terms; moving what another account holds is not.
  if (body.moveDocuments === true && !termsValid(ctx.user.termsVersion ?? null, ctx.env, ctx.now)) {
    throw new HttpError(403, "TERMS_REQUIRED", "terms and age confirmation are required");
  }
  const phone = phoneOf(body);
  const codeId = await checkPhoneCode(ctx, phone, codeOf(body));
  const owner = await one(ctx.deps.query, BY_PHONE, [phone]);
  const other = owner && String(owner.id) !== ctx.user.id ? String(owner.id) : null;
  const canMoveDocuments = other ? !(await hasSocial(ctx, other)) : false;
  if (other && body.moveDocuments !== true) {
    throw new HttpError(409, "PHONE_TAKEN", "this phone belongs to another account", { conflict: "PHONE", provider: "phone", canMoveDocuments });
  }
  if (!other) {
    await consumePhoneCode(ctx, codeId);
    await setPhone(ctx, phone);
    return data(200, { phone, ...await signedInState(ctx, ctx.user.id) }, ctx.rid);
  }
  // Not a security boundary (phone login already opens that account): copy only when the SMS proves the same login, so documents never land in a different person's account.
  const merged = canMoveDocuments ? await userById(ctx, other) : null;
  const copied = await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q) => {
    const tx = { ...ctx, deps: { ...ctx.deps, query: q } };
    // Consuming the code first makes a concurrent second submit fail here and roll back before it writes anything.
    await consumePhoneCode(tx, codeId);
    const rows = merged ? await one(q, COPY_DOCUMENTS, [other, ctx.user.id, ctx.now.toISOString()]) : null;
    if (merged) {
      await query(q, MARK_DELETED, [other, ctx.now.toISOString()]);
      await revokeAll(tx, other, "merged");
    }
    await query(q, RELEASE_PHONE, [other, phone]);
    await query(q, DROP_PHONE_LOGIN, [other, phone]);
    await setPhone(tx, phone);
    return rows;
  });
  const moved = { documents: Number(copied?.documents ?? 0), files: Number(copied?.files ?? 0) };
  return data(200, { phone, moved, ...await signedInState(ctx, ctx.user.id) }, ctx.rid);
};

const sendEmail = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const email = emailOf((await readObject(ctx.request)).email);
  const { loginEmail } = await contactOf(ctx);
  // The login email was already verified by its provider or link, so it needs no second code.
  if (loginEmail && loginEmail.toLowerCase() === email) {
    await query(ctx.deps.query, SET_EMAIL, [ctx.user.id, email, ctx.now.toISOString()]);
    return data(200, { email, verified: true }, ctx.rid);
  }
  return data(202, await sendMailCode(ctx, "CONTACT", email, { ko: "[Push] 이메일 인증 코드", en: "[Push] Your email code" }), ctx.rid);
};

const verifyEmail = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const body = await readObject(ctx.request);
  const email = emailOf(body.email);
  const code = codeOf(body);
  await checkMailCode(ctx, "CONTACT", email, code);
  await query(ctx.deps.query, SET_EMAIL, [ctx.user.id, email, ctx.now.toISOString()]);
  return data(200, { email, verified: true }, ctx.rid);
};

const deleteEmail = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q) => {
    await query(q, DROP_EMAIL, [ctx.user.id]);
    await query(q, DROP_EMAIL_CODES, [ctx.user.id, new Date(ctx.now.getTime() - MAIL_COOLDOWN_SEC * 1000).toISOString()]);
    await query(q, BLANK_EMAIL_CODES, [ctx.user.id, ctx.now.toISOString()]);
  });
  return getContact(ctx);
};

/** The phone goes with its login. An account that has no other login would be locked out, so it keeps the number. */
const deletePhone = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  if (!(await contactOf(ctx)).phone) {return getContact(ctx);}
  await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q) => {
    if (!(await one(q, DROP_PHONE, [ctx.user.id]))) {
      throw new HttpError(409, "PHONE_IS_LOGIN", "this phone is the only login of the account");
    }
    await query(q, DROP_PHONE_LOGINS, [ctx.user.id]);
  });
  return getContact(ctx);
};

const putCountry = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const country = await countryOf(ctx, (await readObject(ctx.request)).country, ctx.user.termsVersion ?? null);
  await saveCountry(ctx, country);
  return data(200, { country, ...await signedInState(ctx, ctx.user.id) }, ctx.rid);
};

export const dispatchContact = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === CONTACT_PATH) {return method === "GET" ? getContact(ctx) : null;}
  if (method === "DELETE" && path === PHONE_PATH) {return deletePhone(ctx);}
  if (method === "DELETE" && path === EMAIL_PATH) {return deleteEmail(ctx);}
  if (method === "PUT" && path === COUNTRY_PATH) {return putCountry(ctx);}
  if (method !== "POST") {return null;}
  if (path === PHONE_PATH) {return verifyPhone(ctx);}
  if (path === EMAIL_SEND_PATH) {return sendEmail(ctx);}
  if (path === EMAIL_PATH) {return verifyEmail(ctx);}
  return null;
};
