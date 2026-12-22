import { maskResidentNumbersInJson } from "../../../../packages/contracts/src/resident-number.ts";
import { MAX_BODY_BYTES } from "../routes/proxy.ts";

/**
 * Bodies that go on as they are: a password or a stored secret may not change (the vault refuses these numbers
 * itself), a webhook is signed over its bytes, and a signed worker call was made from masked text.
 */
const AS_SENT = /^\/api\/v1\/(auth|vault|webhooks|internal)\/|\/webhook(\/|$)/;

/** Everything a user types reaches the workers through here, so registration numbers are masked here, before any of them stores it. */
export const maskResidentNumbersInBody = async (request: Request, path: string, signedByWorker: () => Promise<boolean>): Promise<Request> => {
  const { method, headers } = request;
  if (method === "GET" || method === "HEAD" || AS_SENT.test(path)) {return request;}
  if (!/^application\/([\w.+-]+\+)?json/i.test(headers.get("content-type") ?? "")) {return request;}
  // The proxy refuses a longer body.
  if (Number(headers.get("content-length")) > MAX_BODY_BYTES) {return request;}
  // Anyone can send the header; only a valid signature over this body counts.
  if (headers.has("x-push-body-sha256") && await signedByWorker()) {return request;}
  const body = maskResidentNumbersInJson(await request.text());
  const forwarded = new Headers(headers);
  forwarded.delete("content-length");
  return new Request(request.url, { method, headers: forwarded, body, signal: request.signal });
};
