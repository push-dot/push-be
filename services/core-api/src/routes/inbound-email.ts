import { timingSafeEqual } from "node:crypto";

import { recordAuditEvent } from "../audit.ts";
import { parseTimeField, strictBody } from "../body.ts";
import { one, query } from "../db.ts";
import { HttpError, data, noContent, randomToken, sha256Hex } from "../http.ts";
import type { Ctx } from "../types.ts";

const ALIAS_BASE = "/api/v1/integrations/email/alias";
const MAX_BODY = 200_000;

const notConfigured = (message: string): HttpError => new HttpError(503, "NOT_CONFIGURED", message);
const disabled = (): HttpError => new HttpError(403, "FEATURE_DISABLED", "inbound email is not enabled");

/** The address itself is never stored: only this hash is (F-36). */
export const aliasHash = (address: string): Promise<string> => sha256Hex(address.trim().toLowerCase());

const domainOf = (ctx: Ctx): string => (ctx.env.INBOUND_EMAIL_DOMAIN || "").trim().toLowerCase();

const validDomain = (domain: string): boolean =>
  domain.length >= 3 && domain.length <= 253 && !domain.includes("@") && !/\s/.test(domain)
    && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain);

export const createEmailAlias = async (ctx: Ctx): Promise<Response> => {
  if (ctx.env.EMAIL_INBOUND_ENABLED !== "true") {throw disabled();}
  const domain = domainOf(ctx);
  if (!validDomain(domain)) {throw notConfigured("inbound email domain is not configured");}
  // 32 random bytes: the local part cannot be guessed, and it carries no user id.
  // Cloudflare has no catch-all on a subdomain: one rule for the mailbox takes every plus address.
  const mailbox = ctx.env.INBOUND_EMAIL_MAILBOX || "push";
  const address = `${mailbox}+${randomToken()}@${domain}`;
  const hash = await aliasHash(address);
  const now = ctx.now.toISOString();
  await query(ctx.deps.query,
    `INSERT INTO user_email_aliases (user_id, alias_hash, created_at, rotated_at)
     VALUES ($1, $2, $3, $3)
     ON CONFLICT (user_id) DO UPDATE SET alias_hash = EXCLUDED.alias_hash, rotated_at = EXCLUDED.rotated_at`,
    [ctx.user.id, hash, now]);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "email.alias.created",
    trigger: "user",
    step: "createEmailAlias",
    actor: { kind: "user", userId: ctx.user.id },
    args: { rotated: true },
  });
  // The one and only time the address is returned; afterwards only the hash exists.
  return data(200, { address, domain }, ctx.rid);
};

export const getEmailAlias = async (ctx: Ctx): Promise<Response> => {
  const domain = domainOf(ctx);
  const row = await one(ctx.deps.query,
    "SELECT alias_hash, created_at, rotated_at FROM user_email_aliases WHERE user_id = $1",
    [ctx.user.id]);
  const configured = ctx.env.EMAIL_INBOUND_ENABLED === "true" && validDomain(domain);
  return data(200, {
    configured,
    domain: configured ? domain : null,
    hasAlias: Boolean(row),
    createdAt: row?.created_at ?? null,
    rotatedAt: row?.rotated_at ?? null,
  }, ctx.rid);
};

export const deleteEmailAlias = async (ctx: Ctx): Promise<Response> => {
  await query(ctx.deps.query, "DELETE FROM user_email_aliases WHERE user_id = $1", [ctx.user.id]);
  return noContent(ctx.rid);
};

const secretMatches = (presented: string, expected: string): boolean => {
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  if (left.length !== right.length) {return false;}
  return timingSafeEqual(left, right);
};

/**
 * Internal endpoint called by the Email Worker. It is not user authenticated: the shared
 * EMAIL_INBOUND_SECRET is the credential. An unknown alias is a 404 so the worker rejects the
 * message instead of silently dropping it.
 */
export const receiveInboundEmail = async (ctx: Ctx): Promise<Response> => {
  if (ctx.env.EMAIL_INBOUND_ENABLED !== "true") {throw disabled();}
  const expected = (ctx.env.EMAIL_INBOUND_SECRET || "").trim();
  if (!expected) {throw notConfigured("inbound email secret is not configured");}
  const presented = ctx.request.headers.get("x-push-email-secret") || "";
  if (!secretMatches(presented, expected)) {
    throw new HttpError(401, "UNAUTHENTICATED", "unauthenticated");
  }
  const { values } = await strictBody(ctx.request, {
    alias: { kind: "str", required: true },
    sender: { kind: "str" },
    subject: { kind: "str" },
    snippet: { kind: "str" },
    bodyText: { kind: "str" },
    messageId: { kind: "str", nullable: true },
    senderVerified: { kind: "bool" },
    receivedAt: { kind: "str", nullable: true },
  });
  const alias = String(values.alias).trim().toLowerCase();
  if (!alias || alias.length > 320) {throw new HttpError(400, "VALIDATION_ERROR", "invalid alias");}
  const hash = await aliasHash(alias);
  const owner = await one(ctx.deps.query,
    "SELECT user_id FROM user_email_aliases WHERE alias_hash = $1", [hash]);
  if (!owner) {throw new HttpError(404, "NOT_FOUND", "unknown alias");}
  const userId = String(owner.user_id);
  const bodyText = String(values.bodyText ?? "").slice(0, MAX_BODY);
  const snippet = String(values.snippet ?? "").slice(0, 2000) || bodyText.slice(0, 200);
  const rawMessageId = String(values.messageId ?? "").trim();
  const stripped = rawMessageId.startsWith("<") && rawMessageId.endsWith(">")
    ? rawMessageId.slice(1, -1)
    : rawMessageId;
  const messageId = stripped ? stripped.slice(0, 500) : null;
  const senderVerified = values.senderVerified === true;
  const sender = senderVerified ? String(values.sender ?? "").slice(0, 320) : "";
  const receivedAt = values.receivedAt === null || values.receivedAt === undefined
    ? ctx.now.toISOString()
    : parseTimeField(values.receivedAt, "receivedAt");
  await query(ctx.deps.query,
    `INSERT INTO inbound_emails (id, user_id, alias_hash, sender, subject, snippet, body_text,
       message_id, received_at, created_at, sender_verified)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (user_id, message_id) WHERE message_id IS NOT NULL DO NOTHING`,
    [crypto.randomUUID(), userId, hash, sender,
      String(values.subject ?? "").slice(0, 1000), snippet, bodyText, messageId, receivedAt,
      ctx.now.toISOString(), senderVerified]);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "email.received",
    trigger: "check",
    step: "receiveInboundEmail",
    actor: { kind: "user", userId },
    targetId: messageId,
    args: { messageId },
  });
  return data(200, { stored: true }, ctx.rid);
};

export const dispatchEmailAliases = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === ALIAS_BASE && method === "GET") {return getEmailAlias(ctx);}
  if (path === ALIAS_BASE && method === "POST") {return createEmailAlias(ctx);}
  if (path === ALIAS_BASE && method === "DELETE") {return deleteEmailAlias(ctx);}
  return null;
};