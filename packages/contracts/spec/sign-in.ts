import type { Route, Schema } from "./shared.ts";
import {
  get, post, ref, nullable, obj, str, int, bool, uuid, dateTime, enumOf, body, ok, noContent, redirect, pathParam, query,
  accountType, companyRole, tokenParam,
} from "./shared.ts";
import { accepted, email, notModified, profilePublic, signedInState } from "./account.ts";

const password: Schema = { type: "string", minLength: 8, maxLength: 128, description: "8 to 128 code points" };
const restored: Schema = { ...bool, description: "True when this sign-in canceled a requested account deletion; stays true for sign-ins in the 10 minutes after it." };
const authTokens = {
  accessToken: str,
  refreshToken: str,
  expiresIn: { type: "integer", description: "Access token lifetime in seconds (900)" },
  user: obj({
    id: uuid,
    displayName: str,
    locale: str,
    accountType,
    companyId: nullable(uuid),
    companyRole: nullable(companyRole),
  }),
};
const providerParam = pathParam("provider", enumOf("google", "github", "apple"));
// Optional: the sign-in calls that spend a code or a token, so that a retry after a time-out gets the first answer.
const signInKey = {
  name: "Idempotency-Key",
  in: "header",
  required: false,
  description: "UUID, one per entry. For 10 minutes after a success, the same key and body answer as the first try did (a session or token is a new one) without spending anything. Another body with that key, or a first try still running, is 409 IDEMPOTENCY_CONFLICT. A failed try keeps nothing. Without the header, or with one that is no UUID, a repeat is a new try.",
  schema: { type: "string", format: "uuid" },
};

export const routes: Array<Route> = [
  get("core", "/api/v1/auth/{provider}/start", {
    tag: "auth",
    summary: "Start OAuth login",
    auth: "public",
    description: "Returns the provider authorization URL. GitHub and Apple do not allow accountType=EMPLOYER. Apple uses response_mode=form_post; its callback is POST /api/v1/auth/apple/callback, not GET. redirectUri must be push://auth/callback, http://localhost:5173/auth/callback, or http://localhost|127.0.0.1:<port>/auth/callback with port 1-65535 and no query, hash, or userinfo. https://localhost is allowed only when that origin is in OAUTH_REDIRECT_ORIGINS. An allowed web origin plus /auth/callback also works. 503 NOT_CONFIGURED when the provider client or the Apple team, key, or private key is missing.",
    params: [
      providerParam,
      query("accountType", { ...accountType, default: "PERSONAL" }),
      { name: "codeChallengeMethod", in: "query", required: true, schema: enumOf("S256") },
      { name: "codeChallenge", in: "query", required: true, schema: str, description: "PKCE S256 challenge" },
      { name: "redirectUri", in: "query", required: true, schema: str, description: "Final app callback that receives ?code=" },
    ],
    responses: { 200: ok(obj({ authorizationUrl: str, state: str, expiresAt: dateTime })) },
  }),
  get("core", "/api/v1/auth/{provider}/callback", {
    tag: "auth",
    summary: "OAuth provider callback",
    auth: "public",
    description: "Called by Google or GitHub. Redirects to the redirectUri given at start with ?code=<exchange code> (valid 60s) for POST /api/v1/auth/exchange. GET with provider apple is 400 VALIDATION_ERROR; use POST /api/v1/auth/apple/callback. 503 NOT_CONFIGURED when the provider is not configured. With a valid state every other end redirects there too, with ?error=<name>&state=<state>: SIGN_IN_CANCELLED when the provider sends error=access_denied, PROVIDER_ERROR for any other error, a missing code, or a failed token exchange or identity fetch, EMPLOYER_WORKSPACE_REQUIRED for an employer sign-in with a Google account that is not a Workspace one. An unknown, used or expired state is 401 UNAUTHENTICATED.",
    params: [providerParam, query("code"), query("state"), query("error")],
    responses: { 302: redirect("Redirect to the app callback with ?code= or ?error=") },
  }),
  post("core", "/api/v1/auth/apple/callback", {
    tag: "auth",
    summary: "Apple form_post callback",
    auth: "public",
    description: "Apple sends application/x-www-form-urlencoded code and state. Redirects to the redirectUri from start with ?code= for POST /api/v1/auth/exchange. Does not join an existing account by email. 503 NOT_CONFIGURED when Apple is not configured. 502 PROVIDER_ERROR when Apple token verification fails.",
    body: {
      required: true,
      content: {
        "application/x-www-form-urlencoded": {
          schema: obj({ code: str, state: str, user: str }, ["code", "state"]),
        },
      },
    },
    responses: { 302: redirect("Redirect to the app callback with ?code=") },
  }),
  post("core", "/api/v1/auth/apple/native", {
    tag: "auth",
    summary: "Apple native identity token",
    auth: "public",
    description: "Verifies an identity token from expo-apple-authentication. Audience is the iOS bundle id. The nonce claim is the lowercase hex SHA-256 of the raw nonce. A linked identity returns AuthTokens. First login creates a personal account without a phone and returns AuthTokens (created=true); the phone is asked for at apply time. Does not join an existing account by email. fullName is optional; Apple sends it only on the first authorization, and a new account takes it as its name. 503 NOT_CONFIGURED when APPLE_BUNDLE_ID is empty. 502 PROVIDER_ERROR when JWKS fetch fails. 401 TOKEN_EXPIRED when the identity token is expired. 409 EMAIL_TAKEN (details.accountType) when that Apple subject is already an EMPLOYER.",
    body: body(obj({ identityToken: str, nonce: str, fullName: obj({ givenName: str, familyName: str }, []), profilePublic }, ["identityToken", "nonce"])),
    responses: {
      200: ok(ref("SignInState")),
    },
  }),
  post("core", "/api/v1/auth/exchange", {
    tag: "auth",
    summary: "Exchange OAuth code for tokens",
    auth: "public",
    description: "A linked personal identity returns AuthTokens and creates no user. First personal Google, GitHub, or Apple login creates a personal account without a phone and returns AuthTokens (created=true); an email already used by another account is left off the new one. Employer login still creates or joins by email. Apple does not join an existing account by email. 400 EMAIL_NOT_VERIFIED when a new Google or GitHub email is not verified. 409 EMAIL_TAKEN (details.accountType) when the identity, or an employer email, belongs to the other account type. Clears a pending account deletion on session issue.",
    body: body(obj({ code: str, codeVerifier: str, profilePublic }, ["code", "codeVerifier"])),
    responses: {
      200: ok(ref("SignInState")),
    },
  }),
  post("core", "/api/v1/auth/refresh", {
    tag: "auth",
    summary: "Rotate refresh token",
    auth: "public",
    description: "401 REFRESH_EXPIRED: the refresh token is past its expiry. 401 REFRESH_REVOKED: unknown token, or the session was ended (logout, password reset, account deletion or merge). 401 SESSION_REPLACED: this token was already rotated (another device or a second tab refreshed with it); every session of the user is revoked. A refresh whose answer was lost can be sent again with the same token: 200 with a fresh pair within 24 hours, at most three times, while the pair that replaced the token was never used; the last pair is the valid one. Web: a request with the header `x-csrf: 1` keeps the refresh token in the HttpOnly cookie `push_rt` (Path /api/v1/auth, Secure, SameSite=Lax): the sign-in and refresh responses leave refreshToken out of the body and set the cookie, and a body without refreshToken reads it from the cookie (a refused refresh and a logout clear it). Without the header (the mobile app) the token stays in the body.",
    body: body(obj({ refreshToken: str }, [])),
    responses: {
      200: ok(ref("AuthTokens")),
      401: { description: "REFRESH_EXPIRED, REFRESH_REVOKED or SESSION_REPLACED" },
    },
  }),
  post("core", "/api/v1/auth/logout", {
    tag: "auth",
    summary: "Log out (revoke refresh token)",
    auth: "public",
    description: "Deletes this device's push token (pushToken). Without pushToken every push token of the user from this app is deleted; app is push (default) or push-bot, so a push-bot logout leaves the Push app devices alone. An unknown app is 400 and the session stays. With `x-csrf: 1` and no refreshToken in the body, the `push_rt` cookie is the token, and it is cleared.",
    body: body(obj({ refreshToken: str, pushToken: str, app: enumOf("push", "push-bot") }, [])),
    responses: { 204: noContent },
  }),
  get("gateway", "/api/v1/auth/me", {
    tag: "auth",
    summary: "Current user",
    description: "Answered by the gateway with an ETag (If-None-Match gives 304). Core returns the same fields.",
    responses: { 200: ok(ref("User")), 304: notModified },
  }),
  post("core", "/api/v1/auth/email/signup", {
    tag: "auth",
    summary: "Email signup (sends a 6-digit code)",
    auth: "public",
    description: "Employer accounts only. Mails a 6-digit code (10 minutes, 5 tries) and answers when the next code can be sent. Send it again with the same body to resend: the new code closes the older one. Inside the 60-second cooldown for that email it is 429 RATE_LIMITED (details.retryAfterSec, the seconds left) and nothing is stored or mailed. The password is chosen after the code (POST /auth/email/signup/code, then POST /auth/email/verify), not here; a password field in the body is ignored. 422 FREE_MAIL_DOMAIN (details.field email) when the email domain is free mail (gmail.com, naver.com, ...), before anything is stored or mailed. 429 RATE_LIMITED (details.retryAfterSec 60) after 3 mails per minute for that email (shared with password reset) or 10 signups per minute from one IP. Signup codes are limited to 10 in 24 hours per address and 60 an hour and 200 in 24 hours per IP (429 RATE_LIMITED at a mail limit, with details.retryAfterSec, details.retryAt and details.reason MAIL_ADDRESS or MAIL_ACCOUNT). 409 EMAIL_TAKEN (details.accountType) if a user already has the email.",
    body: body(obj({
      email,
      accountType: enumOf("EMPLOYER"),
      displayName: { type: "string", minLength: 1, maxLength: 80, description: "Trimmed. Blank after trim is rejected. Max 80 code points after trim." },
      agreeTerms: { type: "boolean", enum: [true], description: "The user checked one box: 만 14세 이상이며 이용약관과 개인정보 처리방침에 동의. Anything but true is 400 VALIDATION_ERROR (details.field agreeTerms). Verify stores age14, terms and privacy together, all at the signup time." },
      termsVersion: { type: "string", minLength: 1, maxLength: 64, description: "The terms version the screen showed (GET /legal version). Omitted means 1.3. Same rule as PUT /me/consents/terms: 400 VALIDATION_ERROR (details.field termsVersion) for a version that cannot be agreed to now, before a code is mailed." },
    }, ["email", "accountType", "displayName", "agreeTerms"])),
    responses: { 202: ok(obj({ cooldownSeconds: int, expiresAt: dateTime }), "Accepted") },
  }),
  post("core", "/api/v1/auth/email/signup/code", {
    tag: "auth",
    summary: "Check the signup code",
    auth: "public",
    description: "Spends the newest code mailed for this email and returns the signup token for the next steps: POST /auth/email/signup/business, /auth/email/signup/phone/send, /auth/email/signup/phone, then POST /auth/email/verify with the password. The token lasts 24 hours and is spent by verify. A newer code or another token for the same signup stops the older one. 400 EMAIL_CODE_INVALID (details.attemptsLeft on a wrong code), 400 EMAIL_CODE_EXPIRED, 429 RATE_LIMITED with details.reason TOO_MANY_ATTEMPTS after 5 wrong codes, or details.retryAfterSec 60 after 20 checks per minute from one IP. 409 EMAIL_TAKEN (details.accountType) if a user already has the email.",
    params: [signInKey],
    body: body(obj({ email, code: { type: "string", pattern: String.raw`^\d{6}$` } }, ["email", "code"])),
    responses: { 200: ok(obj({ token: str })) },
  }),
  post("core", "/api/v1/auth/email/signup/business", {
    tag: "auth",
    summary: "Signup step: check the business",
    auth: "public",
    description: "Same fields and NTS check as POST /companies/verify, before the account exists. Kept on the pending signup; doing it again replaces it. 400 VALIDATION_ERROR (details.field bNo, startDt, pNm, bNm, legalName), 422 BUSINESS_NOT_VERIFIED (details.reason MISMATCH, SUSPENDED or CLOSED), 409 COMPANY_EXISTS when a company already has the number, 503 NOT_CONFIGURED without NTS_SERVICE_KEY, 502 PROVIDER_ERROR. 401 UNAUTHENTICATED for an unknown, used or link-era token, 410 TOKEN_EXPIRED (details.email). 429 RATE_LIMITED after 10 per minute from one IP.",
    body: body(obj({
      token: str,
      bNo: { type: "string", pattern: String.raw`^\d{10}$`, description: "Business registration number" },
      startDt: { type: "string", pattern: String.raw`^\d{8}$`, description: "Opening date YYYYMMDD" },
      pNm: { type: "string", description: "Representative name" },
      bNm: { type: "string", description: "Business name; becomes the company name" },
      legalName: str,
    }, ["token", "bNo", "startDt", "pNm", "bNm"])),
    responses: { 200: ok(obj({ bNo: str, name: str, legalName: nullable(str) })) },
  }),
  post("core", "/api/v1/auth/email/signup/phone/send", {
    tag: "auth",
    summary: "Signup step: text a code to the representative phone",
    auth: "public",
    description: "Needs the business step (409 SIGNUP_STEP_REQUIRED, details.step BUSINESS). Same code, cooldown and errors as POST /auth/phone/send: 429 RATE_LIMITED (details.retryAfterSec) inside the cooldown, 503 NOT_CONFIGURED without an SMS provider. A new number replaces the earlier one and needs its own code.",
    body: body(obj({ token: str, phone: { type: "string", pattern: String.raw`^\+[1-9]\d{7,14}$` } }, ["token", "phone"])),
    responses: { 202: ok(obj({ cooldownSeconds: int, expiresAt: dateTime }), "Accepted") },
  }),
  post("core", "/api/v1/auth/email/signup/phone", {
    tag: "auth",
    summary: "Signup step: check the representative phone code",
    auth: "public",
    description: "The phone must be the one the code was sent to. 400 PHONE_CODE_INVALID (details.attemptsLeft on a wrong code), 400 PHONE_CODE_EXPIRED, 429 RATE_LIMITED with details.reason TOO_MANY_ATTEMPTS, 409 SIGNUP_STEP_REQUIRED (details.step BUSINESS or PHONE).",
    params: [signInKey],
    body: body(obj({
      token: str,
      phone: { type: "string", pattern: String.raw`^\+[1-9]\d{7,14}$` },
      code: { type: "string", pattern: String.raw`^\d{6}$` },
    }, ["token", "phone", "code"])),
    responses: { 200: ok(obj({ phone: str })) },
  }),
  post("core", "/api/v1/auth/email/verify", {
    tag: "auth",
    summary: "Verify email and create the account",
    auth: "public",
    description: "Takes the token from POST /auth/email/signup/code and the password the person chooses. With the business and phone steps done it creates, in one statement, the EMPLOYER user (with the verified phone), its verified company and the ADMIN membership, and logs in; 409 SIGNUP_STEP_REQUIRED (details.step BUSINESS or PHONE) before that, and 409 COMPANY_EXISTS if the number was taken meanwhile. A link mailed before signup moved to codes (24 hours) still creates the employer account alone; it verifies the business later with POST /companies/verify. A password of 8 to 128 characters is required (400 VALIDATION_ERROR, details.field password, and the link stays usable); a signup made before this change may omit it and keeps the password it was made with. 400 PASSWORD_COMMON for a very common password or one of only spaces, and 400 PASSWORD_IS_EMAIL when it is the email address or the part before the @ (details.field password; the link stays usable). 409 EMAIL_TAKEN (details.accountType) if a user already has that email. 410 TOKEN_EXPIRED (details.email, the signup email) when the token is unused and past expiry. Unknown or used token is 401 UNAUTHENTICATED.",
    params: [signInKey],
    body: body(obj({ token: str, password }, ["token"])),
    responses: { 200: ok(ref("SignInTokens")) },
  }),
  post("core", "/api/v1/auth/email/signup/invite", {
    tag: "auth",
    summary: "Sign up through a company invitation",
    auth: "public",
    description: "For an invited person without an account: creates an EMPLOYER user with the invitation's email (taken as verified) as MEMBER of the inviting company, accepts the invitation and logs in. Email, company and role come from the invitation only; any other body field is ignored. Show GET /companies/invites/{token} first. 404 NOT_FOUND, the same for an unknown, expired, used, deleted or replaced token and for a company pending deletion. 409 EMAIL_TAKEN (details.accountType) when a user already has the email: the invitation stays open, so sign in and POST /companies/invites/{token}/accept. 400 VALIDATION_ERROR (details.field displayName, password, agreeTerms, termsVersion) and 400 PASSWORD_COMMON before the token is read; 400 PASSWORD_IS_EMAIL (the email address or the part before the @) leaves the invitation open. 429 RATE_LIMITED (details.retryAfterSec 60) after 10 per minute from one IP.",
    params: [signInKey],
    body: body(obj({
      token: str,
      displayName: { type: "string", minLength: 1, maxLength: 80, description: "Trimmed. Blank after trim is rejected." },
      password,
      agreeTerms: { type: "boolean", enum: [true], description: "The user checked one box: 만 14세 이상이며 이용약관과 개인정보 처리방침에 동의." },
      termsVersion: { type: "string", minLength: 1, maxLength: 64, description: "The terms version the screen showed (GET /legal version). Omitted means 1.3." },
    }, ["token", "displayName", "password", "agreeTerms"])),
    responses: { 200: ok(ref("SignInTokens")) },
  }),
  post("core", "/api/v1/auth/email/login", {
    tag: "auth",
    summary: "Email login",
    auth: "public",
    description: "401 INVALID_CREDENTIALS, 403 EMAIL_NOT_VERIFIED. 429 RATE_LIMITED (details.retryAfterSec 60) after 10 attempts per minute for that email. Clears a pending account deletion.",
    body: body(obj({ email, password: str })),
    responses: { 200: ok(ref("SignInTokens")) },
  }),
  post("core", "/api/v1/auth/email/password-reset", {
    tag: "auth",
    summary: "Request password reset link",
    auth: "public",
    description: "202 whether or not the email exists, while the shared mail bucket (3 per minute per email, also used by signup) has room. Over that bucket is 429 RATE_LIMITED (details.retryAfterSec 60). An address also gets at most 5 reset requests an hour, with or without an account (429 RATE_LIMITED at a mail limit, with details.retryAfterSec, details.retryAt and details.reason MAIL_ADDRESS). A mail provider failure is 500 INTERNAL.",
    body: body(obj({ email })),
    responses: { 202: accepted },
  }),
  post("core", "/api/v1/auth/email/password-reset/confirm", {
    tag: "auth",
    summary: "Set new password with reset token",
    auth: "public",
    description: "Revokes every session of the user. 400 PASSWORD_COMMON for a very common password or one of only spaces, and 400 PASSWORD_IS_EMAIL when it is the email address or the part before the @ (details.field password; the link stays usable). 410 TOKEN_EXPIRED (details.email, the account email) when the token is unused and past expiry. Unknown or used token is 401 UNAUTHENTICATED.",
    params: [signInKey],
    body: body(obj({ token: str, password })),
    responses: { 204: noContent },
  }),
  get("core", "/api/v1/auth/email/password-reset/{token}", {
    tag: "auth",
    summary: "Look up a password reset link",
    auth: "public",
    description: "Read-only: does not consume the token. Returns the account email for the reset form. 410 TOKEN_EXPIRED (details.email) when the token is unused and past expiry. Unknown or used token is 401 UNAUTHENTICATED.",
    params: [tokenParam],
    responses: { 200: ok(obj({ email })) },
  }),
  post("core", "/api/v1/auth/phone/send", {
    tag: "auth",
    summary: "Send a personal phone code",
    auth: "optional",
    description: "E.164 phone. 422 PHONE_COUNTRY_UNSUPPORTED for a number outside +82. Stores a hashed 6-digit code. Resend cooldown defaults to 168 seconds (429 RATE_LIMITED, details.retryAfterSec). 503 NOT_CONFIGURED unless PHONE_SMS_MODE=log and APP_ENV=development, or a test sender is injected. The code is never in the response. Employer sessions are 403.",
    body: body(obj({ phone: { type: "string", pattern: String.raw`^\+[1-9]\d{7,14}$` } }, ["phone"])),
    responses: { 202: ok(obj({ cooldownSeconds: int, expiresAt: dateTime }), "Accepted") },
  }),
  post("core", "/api/v1/auth/phone/verify", {
    tag: "auth",
    summary: "Verify a phone code and sign in",
    auth: "optional",
    description: "Authorization is ignored. Logs into the personal account for this phone, or creates a phone-only account (created=true). In production only, BOT_REVIEW_PHONE logs in with BOT_REVIEW_CODE (App Review) and /auth/phone/send texts it nothing; every other phone still needs its SMS code. The review phone gets PHONE_CODE_MAX_ATTEMPTS tries an hour, right ones included, then 429 RATE_LIMITED (details.reason TOO_MANY_ATTEMPTS). It never links a social login; an unknown pendingToken field from older apps is ignored. 400 PHONE_CODE_INVALID, 400 PHONE_CODE_EXPIRED, 409 PHONE_TAKEN (details.conflict PHONE, details.provider phone) when the phone login is linked to another account. It never names the provider of the account that owns the number. A wrong code is 400 PHONE_CODE_INVALID with details.attemptsLeft. Reaching the attempt limit (default 5) makes the next try 429 RATE_LIMITED with details.reason TOO_MANY_ATTEMPTS and details.maxAttempts. Send does not reveal whether a phone is registered. Signup terms are not stored here.",
    params: [signInKey],
    body: body(obj({
      phone: { type: "string", pattern: String.raw`^\+[1-9]\d{7,14}$` },
      code: { type: "string", pattern: String.raw`^\d{6}$` },
      profilePublic,
    }, ["phone", "code"])),
    responses: {
      200: ok(obj({
        accessToken: str,
        refreshToken: str,
        expiresIn: int,
        created: bool,
        restored,
        user: obj({
          id: uuid,
          displayName: str,
          locale: str,
          accountType,
          companyId: nullable(uuid),
          companyRole: nullable(companyRole),
        }),
        ...signedInState,
      }, ["accessToken", "refreshToken", "expiresIn", "created", "restored", "user"])),
    },
  }),
];

export const schemas = {
  User: obj({
    id: uuid,
    displayName: str,
    locale: str,
    createdAt: dateTime,
    accountType,
    companyId: nullable(uuid),
    companyRole: nullable(companyRole),
    email: { type: "string", description: "Empty string when unknown" },
    provider: { type: "string", description: "google, github, apple, email, phone, or empty" },
    plan: enumOf("FREE", "PRO", "ULTRA"),
  }),
  AuthTokens: obj(authTokens),
  SignInTokens: obj({ ...authTokens, restored }),
  SignInState: obj({ ...authTokens, restored, ...signedInState }, ["accessToken", "refreshToken", "expiresIn", "restored", "user"]),
} satisfies Record<string, Schema>;
