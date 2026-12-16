import type { Route } from "./shared.ts";
import { get, post, patch, del, ref, obj, closed, arr, str, bool, uuid, dateTime, nullable, enumOf, body, ok, noContent, pathParam, query } from "./shared.ts";

const secretRef = pathParam("secretRef");
const domain = pathParam("domain", { type: "string", minLength: 3, maxLength: 253, description: "A site domain as GET /vault/sites lists it, such as saramin.co.kr." });
const kind = enumOf("login", "otp", "secret");
const mode = enumOf("persistent", "ephemeral");
const method = enumOf("google", "password");
const site = obj({ domain: str, name: str });

export const schemas = {
  VaultSite: site,
  VaultSecretItem: obj({
    secretRef: uuid,
    kind,
    label: str,
    site: nullable(ref("VaultSite")),
    mode,
    createdAt: dateTime,
    lastUsedAt: nullable(dateTime),
  }),
  VaultSecretList: obj({ items: arr(ref("VaultSecretItem")) }),
  SaveVaultSecretBody: closed({
    requestId: uuid,
    kind,
    site: nullable(closed({ domain: str, name: str }, ["domain"])),
    mode,
    fields: closed({ username: str, password: str, code: str, value: str }, []),
    identityConsent: bool,
  }, ["requestId", "kind", "mode", "fields"]),
  VaultSecretSaved: obj({ secretRef: uuid, status: enumOf("saved") }),
  VaultRequestBody: closed({ requestId: uuid }),
  VaultRequestAnswered: obj({ requestId: uuid, status: enumOf("canceled", "approved", "denied") }),
  VaultLoginMethodBody: closed({ requestId: uuid, method }),
  VaultLoginMethodAnswered: obj({ requestId: uuid, method }),
  VaultSecretUseBody: closed({ requestId: uuid, approved: bool }),
  VaultSiteLogin: obj({
    domain: str,
    name: str,
    method,
    connectedAt: dateTime,
    lastLoginAt: nullable(dateTime),
  }),
  VaultSiteList: obj({
    googleConnected: bool,
    googleEmail: nullable(str),
    items: arr(ref("VaultSiteLogin")),
  }),
  VaultSiteMethodBody: closed({ method }),
  VaultRequestFrame: {
    type: "object",
    description: "A stream frame of an open request without seq, at and turn: request_secure_input, request_login_method or request_secret_use. status is pending.",
    additionalProperties: true,
    properties: { type: enumOf("request_secure_input", "request_login_method", "request_secret_use"), requestId: uuid, status: enumOf("pending"), expiresAt: nullable(dateTime) },
    required: ["type", "requestId", "status"],
  },
  VaultRequestList: obj({ items: arr(ref("VaultRequestFrame")) }),
};

export const routes: Array<Route> = [
  post("core", "/api/v1/vault/secrets", {
    tag: "vault",
    summary: "Save what the user typed into a secure card",
    description: "requestId is the id of the open SECURE_INPUT card (stream frame request_secure_input). No Idempotency-Key is needed and none is stored: the body holds the secret, so it is never hashed or replayed; requestId dedupes. "
      + "The values are encrypted with the user's own key and never echoed or logged. 201 with the secretRef the run resumes with. "
      + "404 REQUEST_NOT_FOUND, 409 REQUEST_NOT_PENDING (already answered), 410 REQUEST_EXPIRED (cards last 10 minutes). "
      + "400 SECRET_KIND_REFUSED when a field is a 주민등록번호 (with or without the dash) or a card number (13-19 digits that pass the Luhn check). "
      + "403 IDENTITY_CONSENT_REQUIRED when the card asks for an identity document and identityConsent is not true. "
      + "A login needs site.domain and is bound to it; a new login for the same site replaces the old one. kind, mode and site must equal what the card asked for. An ephemeral secret is deleted after one use or after 10 minutes.",
    body: body(ref("SaveVaultSecretBody")),
    responses: { 201: ok(ref("VaultSecretSaved")) },
  }),
  get("core", "/api/v1/vault/secrets", {
    tag: "vault",
    summary: "List the saved secrets",
    description: "Labels and sites only; no route returns a value to the app. Newest first, at most 200. Ephemeral secrets past their 10 minutes are left out.",
    responses: { 200: ok(ref("VaultSecretList")) },
  }),
  post("core", "/api/v1/vault/secrets/cancel", {
    tag: "vault",
    summary: "Cancel an open secure card or login-method card",
    description: "The run resumes with optionId canceled. 404 REQUEST_NOT_FOUND, 409 REQUEST_NOT_PENDING, 410 REQUEST_EXPIRED.",
    body: body(ref("VaultRequestBody")),
    responses: { 200: ok(ref("VaultRequestAnswered")) },
  }),
  del("core", "/api/v1/vault/secrets/{secretRef}", {
    tag: "vault",
    summary: "Delete one saved secret",
    description: "204 also when it is already gone.",
    params: [secretRef],
    responses: { 204: noContent },
  }),
  post("core", "/api/v1/vault/login-method", {
    tag: "vault",
    summary: "Answer a login-method card",
    description: "Stores the user's choice for the site and resumes the run with optionId google or password. google needs a connected Google account (409 GOOGLE_NOT_CONNECTED). 404 REQUEST_NOT_FOUND, 409 REQUEST_NOT_PENDING, 410 REQUEST_EXPIRED.",
    body: body(ref("VaultLoginMethodBody")),
    responses: { 200: ok(ref("VaultLoginMethodAnswered")) },
  }),
  get("core", "/api/v1/vault/sites", {
    tag: "vault",
    summary: "List the sites the user logs in to",
    description: "googleEmail is the address of the user's Google sign-in; it is null when the Google account was connected from another sign-in.",
    responses: { 200: ok(ref("VaultSiteList")) },
  }),
  patch("core", "/api/v1/vault/sites/{domain}", {
    tag: "vault",
    summary: "Change the login method of a site",
    description: "404 NOT_FOUND for a site the user has not connected. 409 GOOGLE_NOT_CONNECTED for google without a Google account.",
    params: [domain],
    body: body(ref("VaultSiteMethodBody")),
    responses: { 200: ok(ref("VaultSiteLogin")) },
  }),
  del("core", "/api/v1/vault/sites/{domain}", {
    tag: "vault",
    summary: "Disconnect a site",
    description: "In one transaction: the site's login method, every secret bound to the domain and its stored site cookies are deleted. 204 also when nothing was there.",
    params: [domain],
    responses: { 204: noContent },
  }),
  post("core", "/api/v1/vault/secret-use", {
    tag: "vault",
    summary: "Answer a secret-use card",
    description: "Sent after device authentication succeeded when approved is true. The run resumes with optionId approved or denied; an approval lets the AI's browser step read the secret for 5 minutes. 404 REQUEST_NOT_FOUND, 409 REQUEST_NOT_PENDING, 410 REQUEST_EXPIRED.",
    body: body(ref("VaultSecretUseBody")),
    responses: { 200: ok(ref("VaultRequestAnswered")) },
  }),
  get("core", "/api/v1/vault/requests", {
    tag: "vault",
    summary: "List the open secure cards after a reload",
    description: "status=pending only (400 otherwise). Each item is the stream frame of an open request without seq, at and turn. Answered cards are not replayed.",
    params: [query("status", enumOf("pending"), "Only pending is supported")],
    responses: { 200: ok(ref("VaultRequestList")) },
  }),
];
