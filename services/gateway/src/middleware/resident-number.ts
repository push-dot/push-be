import { maskResidentNumbersInJson } from "../../../../packages/contracts/src/resident-number.ts";
import { MAX_BODY_BYTES } from "../routes/proxy.ts";

/** Bodies that go on as they are: a webhook is signed over its bytes, and a signed worker call was made from masked text. */
const AS_SENT = /^\/api\/v1\/(webhooks|internal)\/|\/webhook(\/|$)/;

/**
 * Fields a program or the sign-in itself needs unchanged. Every other text is masked, so a new field is masked
 * until it is named here. In the vault these are the secret, which the vault refuses or keeps as typed.
 */
const KEPT_AUTH: ReadonlySet<string> = new Set(["password", "code", "codeVerifier", "token", "refreshToken", "identityToken", "nonce", "pushToken", "phone", "email", "bNo"]);
const KEPT_VAULT: ReadonlySet<string> = new Set(["password", "code", "username", "value", "requestId"]);
const keptOf = (path: string): ReadonlySet<string> | undefined => {
  if (path.startsWith("/api/v1/auth/")) {return KEPT_AUTH;}
  return path.startsWith("/api/v1/vault/") ? KEPT_VAULT : undefined;
};

/** Everything a user types reaches the workers through here, so registration numbers are masked here, before any of them stores it. */
export const maskResidentNumbersInBody = async (request: Request, path: string, signedByWorker: () => Promise<boolean>): Promise<Request> => {
  const { method, headers } = request;
  if (method === "GET" || method === "HEAD" || AS_SENT.test(path)) {return request;}
  if (!/^application\/([\w.+-]+\+)?json/i.test(headers.get("content-type") ?? "")) {return request;}
  // The proxy refuses a longer body.
  if (Number(headers.get("content-length")) > MAX_BODY_BYTES) {return request;}
  // Anyone can send the header; only a valid signature over this body counts.
  if (headers.has("x-push-body-sha256") && await signedByWorker()) {return request;}
  const body = maskResidentNumbersInJson(await request.text(), keptOf(path));
  const forwarded = new Headers(headers);
  forwarded.delete("content-length");
  return new Request(request.url, { method, headers: forwarded, body, signal: request.signal });
};
