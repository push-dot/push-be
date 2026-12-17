import { signCodeRequest } from "../src/hmac.ts";
import type { CodeAudience, CodeSignInput } from "../src/hmac.ts";

export const SECRET = "code-test-secret";
export const USER = "12345678-1234-5678-1234-567812345678";
export const NOW = new Date("2026-12-12T00:00:00.000Z");

export async function signedRequest(
  method: string,
  path: string,
  body: string | Uint8Array,
  extra: { contentType?: string; plan?: string; audience?: CodeAudience; userId?: string; key?: string; secret?: string; nonce?: string; at?: Date; tamper?: boolean } = {},
): Promise<Request> {
  const input: CodeSignInput = {
    ts: String(Math.floor((extra.at ?? NOW).getTime() / 1000)),
    method,
    path: path.split("?")[0] || path,
    query: path.includes("?") ? path.slice(path.indexOf("?") + 1) : "",
    audience: extra.audience ?? "user",
    actAs: (extra.userId ?? USER).toLowerCase(),
    plan: extra.plan ?? "PRO",
    idempotencyKey: extra.key ?? "",
    nonce: extra.nonce === undefined ? crypto.randomUUID() : extra.nonce,
    body,
  };
  const signed = await signCodeRequest(extra.secret ?? SECRET, input);
  if (extra.tamper) {signed.signature = signed.signature.slice(0, -1) + (signed.signature.endsWith("0") ? "1" : "0");}
  const headers = new Headers({ "content-type": extra.contentType ?? "application/json" });
  headers.set("x-push-internal-ts", input.ts);
  headers.set("x-push-code-sig", signed.signature);
  headers.set("x-push-body-sha256", signed.bodySha256);
  headers.set("x-push-act-as", input.actAs);
  headers.set("x-push-plan", input.plan);
  headers.set("x-push-code-audience", input.audience);
  if (input.idempotencyKey) {headers.set("idempotency-key", input.idempotencyKey);}
  if (input.nonce) {headers.set("x-code-nonce", input.nonce);}
  return new Request(`https://code-api.internal${path}`, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : (typeof body === "string" ? body : new Uint8Array(body)),
  });
}
