import { redact } from "./observability.ts";

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const KR_PHONE = /(\+?\d{1,3}[-\s.]?)?\(?0?1[016789]\)?[-\s.]?\d{3,4}[-\s.]?\d{4}/g;
const LONG_DIGITS = /\+?\d[\d\s-]{8,}\d/g;
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g;
const LONG_SECRET = /\b[A-Za-z0-9_-]{32,}\b/g;

/** Stack traces keep long identifiers (Swift/Rust mangled symbols); only free text drops 32+ char runs as likely secrets. */
export function scrubPii(text: string, { stack = false } = {}): string {
  const scrubbed = redact(text)
    .replaceAll(EMAIL, "[email]")
    .replaceAll(KR_PHONE, "[phone]")
    .replaceAll(LONG_DIGITS, "[phone]")
    .replaceAll(BEARER, "Bearer [token]")
    .replaceAll(JWT, "[token]");
  return stack ? scrubbed : scrubbed.replaceAll(LONG_SECRET, "[token]");
}
