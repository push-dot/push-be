import { maskSensitiveNumbersInJson } from "../../../../packages/contracts/src/sensitive-numbers.ts";
import { MAX_BODY_BYTES } from "../routes/proxy.ts";

/**
 * Bodies that go on as they are: a webhook is signed over its bytes, a signed worker call was made from masked
 * text, and a billing body holds only what a store or a payment service made (an Apple purchase id passes the
 * card check once in ten).
 */
const AS_SENT = /^\/api\/v1\/(webhooks|internal|billing)\/|\/webhook(\/|$)/;

/** Tokens, hashes and storage keys a program made. Their digit runs can look like a number and must arrive unchanged. */
const PROGRAM = ["token", "pushToken", "deviceId", "payloadHash", "stdoutHash", "stderrHash", "contentHash", "gmailPageToken", "imageKey", "logoKey", "avatarKey"];
const KEPT: ReadonlySet<string> = new Set(PROGRAM);
/**
 * Fields a program or the sign-in itself needs unchanged. Every other text is masked, so a new field is masked
 * until it is named here. In the vault these are the secret, which the vault refuses or keeps as typed.
 */
const KEPT_AUTH: ReadonlySet<string> = new Set([...PROGRAM, "password", "code", "codeVerifier", "refreshToken", "identityToken", "nonce", "phone", "email", "bNo"]);
const KEPT_VAULT: ReadonlySet<string> = new Set([...PROGRAM, "password", "code", "username", "value", "requestId"]);
/** A person's own API key for Push Code: a secret a program made. */
const KEPT_CODE_KEY: ReadonlySet<string> = new Set([...PROGRAM, "key"]);
const keptOf = (path: string): ReadonlySet<string> => {
  if (path.startsWith("/api/v1/auth/")) {return KEPT_AUTH;}
  if (path.startsWith("/api/v1/me/code-keys/")) {return KEPT_CODE_KEY;}
  return path.startsWith("/api/v1/vault/") ? KEPT_VAULT : KEPT;
};

/** Everything a user types reaches the workers through here, so sensitive numbers are masked here, before any of them stores it. */
export const maskSensitiveNumbersInBody = async (request: Request, path: string, signedByWorker: () => Promise<boolean>): Promise<Request> => {
  const { method, headers } = request;
  if (method === "GET" || method === "HEAD" || AS_SENT.test(path)) {return request;}
  if (!/^application\/([\w.+-]+\+)?json/i.test(headers.get("content-type") ?? "")) {return request;}
  // The proxy refuses a longer body.
  if (Number(headers.get("content-length")) > MAX_BODY_BYTES) {return request;}
  // Anyone can send the header; only a valid signature over this body counts.
  if (headers.has("x-push-body-sha256") && await signedByWorker()) {return request;}
  const body = maskSensitiveNumbersInJson(await request.text(), keptOf(path));
  const forwarded = new Headers(headers);
  forwarded.delete("content-length");
  return new Request(request.url, { method, headers: forwarded, body, signal: request.signal });
};
