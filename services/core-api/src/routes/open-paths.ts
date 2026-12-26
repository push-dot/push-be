import { isImageRead } from "./images.ts";
import { isGoogleCallback } from "./integrations.ts";
import { isGithubCallback } from "./github.ts";
import { isGithubWebhook } from "./github-webhook.ts";
import { isCalendarWebhook } from "./calendar-webhook.ts";
import { isDriveCallback } from "./drive.ts";
import { isNotionCallback } from "./notion.ts";
import { isBrowserViewer } from "./browser.ts";

const PUBLIC = new Set([
  "/api/v1/auth/exchange",
  "/api/v1/auth/refresh",
  "/api/v1/auth/logout",
  "/api/v1/billing/webhook/app-store",
  "/api/v1/billing/webhook/google-play",
]);
const EMAIL_PUBLIC = new Set([
  "/api/v1/auth/email/signup",
  "/api/v1/auth/email/verify",
  "/api/v1/auth/email/signup/invite",
  "/api/v1/auth/email/signup/code",
  "/api/v1/auth/email/signup/business",
  "/api/v1/auth/email/signup/phone/send",
  "/api/v1/auth/email/signup/phone",
  "/api/v1/auth/email/login",
  "/api/v1/auth/email/password-reset",
  "/api/v1/auth/email/password-reset/confirm",
]);
const PHONE_PUBLIC = new Set([
  "/api/v1/auth/phone/send",
  "/api/v1/auth/phone/verify",
]);
export const LEGAL_PATH = "/api/v1/legal";
const POSTING_UUID = /^\/api\/v1\/postings\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APPLICANT_COUNTS = /^\/api\/v1\/postings\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/applicant-counts$/i;

export const isGuestRead = (method: string, path: string): boolean => {
  if (method !== "GET") {return false;}
  return path === "/api/v1/postings"
    || path === "/api/v1/postings/locations"
    || path === "/api/v1/postings/facets"
    || path === "/api/v1/skills"
    || path === "/api/v1/search"
    || path === "/api/v1/search/counts"
    || path === "/api/v1/search/trending"
    || POSTING_UUID.test(path)
    || APPLICANT_COUNTS.test(path);
};

const TERMS_OPEN = new Set([
  "GET /api/v1/me",
  "DELETE /api/v1/me",
  "GET /api/v1/me/consents",
  "PUT /api/v1/me/consents",
  "PUT /api/v1/me/consents/terms",
  "GET /api/v1/me/bot-access",
  "POST /api/v1/me/contact/phone",
]);

// The phone step, the terms screen, account deletion, and sign-out must work before the terms are accepted.
export const termsOpen = (method: string, path: string): boolean =>
  TERMS_OPEN.has(`${method} ${path}`) || path.startsWith("/api/v1/auth/");

export function isPublic(method: string, path: string, authorization = ""): boolean {
  if (PUBLIC.has(path)) {return true;}
  if (method === "POST" && EMAIL_PUBLIC.has(path)) {return true;}
  if (method === "POST" && PHONE_PUBLIC.has(path)) {return true;}
  if (method === "GET" && /^\/api\/v1\/auth\/email\/password-reset\/[^/]+$/.test(path)) {return true;}
  if (method === "POST" && (path === "/api/v1/auth/apple/callback" || path === "/api/v1/auth/apple/native")) {return true;}
  if (method === "GET" && /^\/api\/v1\/auth\/[^/]+\/(start|callback)$/.test(path)) {return true;}
  if (method === "GET" && /^\/api\/v1\/companies\/invites\/[^/]+$/.test(path)) {return true;}
  if (method === "GET" && path === LEGAL_PATH) {return true;}
  if (isImageRead(method, path)) {return true;}
  if (isGoogleCallback(method, path)) {return true;}
  if (isNotionCallback(method, path)) {return true;}
  if (isDriveCallback(method, path)) {return true;}
  if (isGithubCallback(method, path) || isGithubWebhook(method, path)) {return true;}
  if (isCalendarWebhook(method, path)) {return true;}
  if (method === "GET" && /^\/api\/v1\/documents\/shared\/[^/]+$/.test(path)) {return true;}
  // J-31: the viewer URL is a one-time token, so it authenticates itself.
  if (isBrowserViewer(method, path)) {return true;}
  return authorization === "" && isGuestRead(method, path);
}
