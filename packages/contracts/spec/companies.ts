import type { Route, Schema } from "./shared.ts";
import {
  get, post, patch, del, ref, nullable, obj, str, int, bool, uuid, dateTime, enumOf, body, ok, okList, noContent, pathParam,
  companyRole, tokenParam,
} from "./shared.ts";
import { email } from "./account.ts";

const employerPlan =enumOf("BASIC", "PRO", "ULTRA");
const userIdParam = pathParam("userId");
const inviteIdParam = pathParam("id");

export const routes: Array<Route> = [
  get("core", "/api/v1/me/company-verification", {
    tag: "auth",
    summary: "Read my company verification",
    description: "Personal accounts only (403 FORBIDDEN otherwise). null until a company mail is verified. An expired verification stays with expired=true until it is renewed or removed; it no longer counts for the badge or 회사 숨기기. companyName is the business-verified company whose employer members log in with emailDomain, computed on each read; null when there is none or more than one.",
    responses: { 200: ok(nullable(ref("CompanyVerification"))) },
  }),
  post("core", "/api/v1/me/company-verification/email", {
    tag: "auth",
    summary: "Send a company mail code",
    description: "Personal accounts only. Mails a 6-digit code (10 minutes, 5 tries). Resend cooldown 60 seconds (429 RATE_LIMITED, details.retryAfterSec), separate from the contact email code. At most 10 codes an hour and 20 in 24 hours per person, 10 in 24 hours per address, contact and company codes counted together (429 RATE_LIMITED at a mail limit, with details.retryAfterSec, details.retryAt and details.reason MAIL_ACCOUNT or MAIL_ADDRESS). 422 FREE_MAIL_DOMAIN for a free mail domain (gmail.com, naver.com and others). 409 EMAIL_IN_USE when another account holds a live verification with this email.",
    body: body(obj({ email }, ["email"])),
    responses: { 202: ok(obj({ cooldownSeconds: int, expiresAt: dateTime }), "Accepted") },
  }),
  post("core", "/api/v1/me/company-verification", {
    tag: "auth",
    summary: "Verify my company mail",
    description: "Personal accounts only. The email must be the one the newest company code was sent to. Replaces the caller's earlier verification (one current company) and is valid for 12 months. 400 EMAIL_CODE_INVALID (details.attemptsLeft on a wrong code), 400 EMAIL_CODE_EXPIRED, 429 RATE_LIMITED with details.reason TOO_MANY_ATTEMPTS, 422 FREE_MAIL_DOMAIN, 409 EMAIL_IN_USE when another account holds a live verification with this email.",
    body: body(obj({ email, code: { type: "string", pattern: String.raw`^\d{6}$` } }, ["email", "code"])),
    responses: { 200: ok(ref("CompanyVerification")) },
  }),
  patch("core", "/api/v1/me/company-verification", {
    tag: "auth",
    summary: "Show or hide my company badge",
    description: "Personal accounts only (403 FORBIDDEN otherwise). Keeps the verification and only toggles the badge; 회사 숨기기 still uses the verified domain. 400 VALIDATION_ERROR (details.field showBadge) unless showBadge is a boolean. 404 NOT_FOUND when the caller has no verification.",
    body: body(obj({ showBadge: bool }, ["showBadge"])),
    responses: { 200: ok(ref("CompanyVerification")) },
  }),
  del("core", "/api/v1/me/company-verification", {
    tag: "auth",
    summary: "Remove my company verification",
    description: "Personal accounts only. Idempotent.",
    responses: { 204: noContent },
  }),

  post("core", "/api/v1/companies/verify", {
    tag: "companies",
    summary: "Verify business registration and create company",
    description: "EMPLOYER only. The four fields are trimmed before the pattern check. Checks the business with the NTS API and makes the caller ADMIN. 422 BUSINESS_NOT_VERIFIED (details.reason MISMATCH, SUSPENDED or CLOSED). 409 COMPANY_EXISTS or CONFLICT (already in a company). 503 NOT_CONFIGURED when NTS_SERVICE_KEY is empty. 502 PROVIDER_ERROR when the NTS call fails. Only legalName is returned of the profile fields.",
    body: body(obj({
      bNo: { type: "string", pattern: String.raw`^\d{10}$`, description: "Business registration number" },
      startDt: { type: "string", pattern: String.raw`^\d{8}$`, description: "Opening date YYYYMMDD" },
      pNm: { type: "string", minLength: 1, description: "Representative name" },
      bNm: { type: "string", minLength: 1, description: "Business name" },
      legalName: { type: "string", maxLength: 120, description: "Optional registered company name. Trimmed; empty is ignored" },
    })),
    responses: { 201: ok(ref("Company"), "Created") },
  }),
  get("core", "/api/v1/companies/me", {
    tag: "companies",
    summary: "My company",
    responses: { 200: ok(ref("Company")) },
  }),
  patch("core", "/api/v1/companies/me", {
    tag: "companies",
    summary: "Update company profile",
    description: "ADMIN only. Only the listed keys are allowed; null clears a field.",
    body: body({
      type: "object",
      additionalProperties: false,
      properties: {
        logoKey: nullable({ type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$", description: "Key from POST /api/v1/uploads/images. Must not contain .." }),
        industry: nullable({ type: "string", minLength: 1, maxLength: 80 }),
        website: nullable({ type: "string", format: "uri", maxLength: 2000, description: "http or https URL with no username or password" }),
        intro: nullable({ type: "string", minLength: 1, maxLength: 2000 }),
        representativeName: nullable({ type: "string", minLength: 1, maxLength: 80 }),
        legalName: nullable({ type: "string", maxLength: 120, description: "Registered company name. Trimmed; empty clears it. name stays the brand name" }),
      },
    }),
    responses: { 200: ok(ref("Company")) },
  }),
  get("core", "/api/v1/companies/me/members", {
    tag: "companies",
    summary: "List company members",
    responses: { 200: okList(ref("CompanyMember")) },
  }),
  patch("core", "/api/v1/companies/me/members/{userId}", {
    tag: "companies",
    summary: "Transfer ADMIN role to a member",
    description: "ADMIN only. 204 and no change when the target is already ADMIN, including a transfer to yourself. Otherwise the caller becomes MEMBER.",
    params: [userIdParam],
    body: body({ type: "object", additionalProperties: false, properties: { role: enumOf("ADMIN") }, required: ["role"] }),
    responses: { 204: noContent },
  }),
  del("core", "/api/v1/companies/me/members/{userId}", {
    tag: "companies",
    summary: "Remove a company member",
    description: "ADMIN only. 409 CONFLICT when removing the last ADMIN.",
    params: [userIdParam],
    responses: { 204: noContent },
  }),
  get("core", "/api/v1/companies/me/invites", {
    tag: "companies",
    summary: "List pending invites",
    description: "Any company member. Pending invites only. Sending, resending and cancelling stay ADMIN only.",
    responses: { 200: okList(ref("CompanyInvite")) },
  }),
  post("core", "/api/v1/companies/me/invites/{id}/resend", {
    tag: "companies",
    summary: "Resend an invite",
    description: "ADMIN only. Rotates the token and expiry (an expired invite is revived) and mails the new link. 404 NOT_FOUND when the invite is unknown, accepted or another company's. 403 SEAT_LIMIT when reviving an expired invite with seats full (checked in the same statement that rotates the token, so concurrent resends cannot overfill). 429 RATE_LIMITED with details.retryAfterSec when the invite was sent less than 60 seconds ago. Sends and resends together are limited to 20 an hour and 50 in 24 hours per company, and 3 in 24 hours per address over all companies (429 RATE_LIMITED at a mail limit, with details.retryAfterSec, details.retryAt and details.reason INVITE_COMPANY or MAIL_ADDRESS). 502 PROVIDER_ERROR when invite mail fails; the old token stays valid.",
    params: [inviteIdParam],
    responses: { 200: ok(ref("CompanyInvite")) },
  }),
  del("core", "/api/v1/companies/me/invites/{id}", {
    tag: "companies",
    summary: "Cancel a pending invite",
    description: "ADMIN only. Frees the seat. 404 NOT_FOUND when the invite is unknown, accepted or another company's.",
    params: [inviteIdParam],
    responses: { 204: noContent },
  }),
  post("core", "/api/v1/companies/me/invites", {
    tag: "companies",
    summary: "Invite a member by email",
    description: "ADMIN only. One open invitation per email: inviting an email that has one, pending or expired, sends it again. 429 RATE_LIMITED with details.retryAfterSec when it was sent less than 60 seconds ago. 20 mails an hour and 50 in 24 hours per company, resends included, and 3 in 24 hours per address over all companies (429 RATE_LIMITED at a mail limit, with details.retryAfterSec, details.retryAt and details.reason INVITE_COMPANY or MAIL_ADDRESS). 422 FREE_MAIL_DOMAIN (details.field email) when the email domain is free mail. 403 SEAT_LIMIT when seats are full. 409 CONFLICT if already a member. 502 PROVIDER_ERROR when invite mail fails. A failed resend leaves the old token in place.",
    body: body(obj({ email })),
    responses: { 201: ok(obj({ email: str }), "Created") },
  }),
  get("core", "/api/v1/companies/invites/{token}", {
    tag: "companies",
    summary: "Preview an invite",
    auth: "public",
    description: "404 when the token is unknown, accepted, expired, or the company is pending deletion. details.reason is INVALID (unknown token), ACCEPTED, COMPANY_DELETING or EXPIRED; EXPIRED also carries details.companyName, details.inviterName (empty when the inviter is gone) and details.expiresAt.",
    params: [tokenParam],
    responses: {
      200: ok(obj({ companyName: str, inviterName: str, inviterRole: companyRole, email: str, expiresAt: dateTime })),
    },
  }),
  post("core", "/api/v1/companies/invites/{token}/accept", {
    tag: "companies",
    summary: "Accept an invite",
    description: "EMPLOYER only; the account email must match the invite email (403). Joins as MEMBER. 409 CONFLICT when the invite is already accepted, the company is pending deletion, or the user is already in a company. Errors carry details.reason: INVALID (404 unknown token), EXPIRED (404, with details.companyName, details.inviterName and details.expiresAt), ACCEPTED (409), COMPANY_DELETING (409), EMAIL_MISMATCH (403), ALREADY_MEMBER (409).",
    params: [tokenParam],
    responses: { 204: noContent },
  }),
];

export const schemas = {
  CompanyVerification: obj({
    email: { type: "string", description: "The verified company email, shown only to its owner" },
    emailDomain: str,
    companyName: { ...nullable(str), description: "The linked business-verified company, or null" },
    verifiedAt: dateTime,
    expiresAt: { ...dateTime, description: "12 months after verifiedAt" },
    expired: bool,
    showBadge: { type: "boolean", description: "Whether the 재직 인증 badge (verifiedCompany) shows on the owner's profile, posts and comments. Defaults to true. 회사 숨기기 ignores it." },
  }),
  Company: obj({
    id: uuid,
    bNo: str,
    name: str,
    plan: nullable(employerPlan),
    verifiedAt: nullable(dateTime),
    role: companyRole,
    seats: obj({ used: int, limit: { type: "integer", description: "PRO 2, ULTRA 5, otherwise 0" } }),
    logoKey: nullable(str),
    logoUrl: nullable(str),
    industry: nullable(str),
    website: nullable(str),
    intro: nullable(str),
    representativeName: nullable(str),
    legalName: nullable(str),
  }, ["id", "bNo", "name", "plan", "verifiedAt", "role", "seats"]),
  CompanyMember: obj({
    userId: uuid,
    email: str,
    displayName: str,
    role: companyRole,
    joinedAt: dateTime,
  }),
  CompanyInvite: obj({
    id: uuid,
    email: str,
    expiresAt: dateTime,
    invitedAt: { ...dateTime, description: "Last send: expiresAt minus the 7 day invite TTL" },
  }),
} satisfies Record<string, Schema>;
