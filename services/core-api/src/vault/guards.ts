/**
 * What the vault refuses to hold, and what it refuses to let into a chat text. Pure functions, no I/O.
 * A 주민등록번호 and a card number are never stored (assistant-plan, 보안 입력 "하지 않을 것").
 * Identity documents (여권·운전면허·외국인등록번호) are not accepted either (D2).
 */

import { maskSensitive } from "../../../../packages/contracts/src/sensitive-numbers.ts";

const MASK = "••••";

/** The approvals kinds the vault owns. They are answered through /api/v1/vault, never through the generic approval route. */
export const VAULT_KINDS: ReadonlyArray<string> = ["SECURE_INPUT", "SECRET_USE"];

const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// yymmdd, an optional dash, then the gender digit and six more digits. 5-8 are the foreigner digits; 1-4 are citizens.
const RRN = /(?<!\d)(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])[-‐‑–]?([1-8])\d{6}(?!\d)/g;

const validRrn = (match: RegExpExecArray): boolean => {
  const month = Number(match[2]);
  const day = Number(match[3]);
  return day <= MONTH_DAYS[month - 1];
};

/** True when the text holds a 주민등록번호 (with or without the dash). */
export const hasRrn = (text: string): boolean => {
  for (const match of text.matchAll(RRN)) {
    if (validRrn(match)) {return true;}
  }
  return false;
};

const luhn = (digits: string): boolean => {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) {n -= 9;}
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
};

// 13-19 digits, single spaces or dashes between them.
const CARD = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;

/** True when the text holds a payment card number: 13-19 digits that pass the Luhn check. */
export const hasCardNumber = (text: string): boolean => {
  for (const match of text.matchAll(CARD)) {
    if (luhn(match[0].replaceAll(/\D/g, ""))) {return true;}
  }
  return false;
};

/** A field value the vault never stores. */
export const refusedValue = (value: string): boolean => hasRrn(value) || hasCardNumber(value)
  // The one rule also reads full-width digits and other signs between them.
  || maskSensitive(value).kinds.some((kind) => kind === "RESIDENT_NUMBER" || kind === "CARD" || kind === "SSN");

const REFUSED_LABEL = /주민\s*(등록)?\s*번호|주민\s*등록|주민\s*증|resident\s*registration|\brrn\b|social\s*security|\bssn\b|카드\s*번호|신용\s*카드|체크\s*카드|카드\s*(유효|비밀|cvc|cvv)|card\s*(number|no\b|num\b)|credit\s*card|debit\s*card|\bcvc\b|\bcvv\b/i;

// 고유식별정보(여권·운전면허·외국인등록번호): D2에 따라 받지 않아요.
const IDENTITY_LABEL = /여권|운전\s*면허|외국인\s*등록|passport|driver'?s?[\s_-]*licen[cs]e|alien[\s_-]*registration/i;

/** True when a card label or request text asks for a 주민등록번호, a card number or an identity document. */
export const asksForRefused = (text: string): boolean => REFUSED_LABEL.test(text) || IDENTITY_LABEL.test(text);

const strings = (value: unknown, out: Array<string> = [], depth = 0): Array<string> => {
  if (typeof value === "string") {out.push(value);}
  else if (depth < 4 && Array.isArray(value)) {for (const item of value) {strings(item, out, depth + 1);}}
  else if (depth < 4 && typeof value === "object" && value !== null) {for (const item of Object.values(value)) {strings(item, out, depth + 1);}}
  return out;
};

/** True when any string anywhere in a request payload asks for a 주민등록번호 or a card number. */
export const payloadAsksForRefused = (payload: unknown): boolean => strings(payload).some(asksForRefused);

const hasPlain = /[!-~]/;

// Hangul particles after the word 비밀번호, then an optional colon or equals sign.
const KOREAN_PASSWORD = /(비밀\s*번호|비번|패스워드)(\s*(?:은|는|이|가|을|를)?\s*[:=]?\s*)(\S+)/gi;
const ENGLISH_PASSWORD = /\b(password|passwd|pwd|pw)(\s*(?:[:=]|is\b)\s*)(\S+)/gi;

export type Scrubbed = { text: string; found: boolean };

/**
 * Replaces a password-like value in a chat text with "••••". A Korean word after 비밀번호 is prose
 * ("비밀번호 변경해줘"), so a Korean value counts only when it has a letter, digit or symbol of the ASCII range.
 * Sensitive numbers are masked with "*" by the one rule, and what this file alone catches the same way.
 */
export const scrubChatText = (text: string): Scrubbed => {
  let found = false;
  const keepWord = (_all: string, word: string, gap: string, value: string): string => {
    if (!hasPlain.test(value) || value.startsWith(MASK)) {return _all;}
    found = true;
    return `${word}${gap}${MASK}`;
  };
  let out = text.replaceAll(KOREAN_PASSWORD, keepWord).replaceAll(ENGLISH_PASSWORD, keepWord);
  const stars = (part: string): string => {
    found = true;
    return part.replaceAll(/\d/g, "*");
  };
  const ruled = maskSensitive(out);
  found ||= ruled.kinds.length > 0;
  out = ruled.text.replaceAll(RRN, (all: string, ...rest: Array<unknown>) => {
    const month = Number(rest[1]);
    const day = Number(rest[2]);
    return day <= MONTH_DAYS[month - 1] ? all.slice(0, -6) + stars(all.slice(-6)) : all;
  });
  // 13 and 17 to 19 digits are cards here, not in the rule.
  out = out.replaceAll(CARD, (all) => (luhn(all.replaceAll(/\D/g, "")) ? stars(all.slice(0, -4)) + all.slice(-4) : all));
  return { text: out, found };
};

// Hosts where the registrable name is shared by many tenants: a login there binds the exact host only.
const SHARED_HOSTS = new Set([
  "github.io", "blogspot.com", "vercel.app", "netlify.app", "pages.dev", "herokuapp.com", "notion.site", "tistory.com",
  "wixsite.com", "workers.dev", "web.app", "firebaseapp.com", "myshopify.com", "cafe24.com",
]);
const SECOND_LEVEL = new Set(["co", "or", "ne", "go", "ac", "re", "pe", "hs", "ms", "es", "sc", "com", "net", "org", "gov", "edu"]);
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

const isPublicSuffix = (host: string): boolean => {
  const labels = host.split(".");
  if (labels.length === 1) {return true;}
  return labels.length === 2 && SECOND_LEVEL.has(labels[0]) && labels[1].length === 2;
};

/** A name like saramin.co.kr: one label above the public suffix. Only such a domain also covers its subdomains. */
export const isRegistrable = (host: string): boolean => {
  if (SHARED_HOSTS.has(host) || isPublicSuffix(host)) {return false;}
  const labels = host.split(".");
  if (labels.length === 2) {return true;}
  return labels.length === 3 && SECOND_LEVEL.has(labels[1]) && labels[2].length === 2;
};

const hostOf = (raw: string): string | null => {
  let url: URL;
  try {
    url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.username || url.password) {return null;}
  const host = url.hostname.replace(/\.$/, "").toLowerCase();
  if (!host.includes(".") || IPV4.test(host) || host.includes(":") || host.startsWith("[")) {return null;}
  return host;
};

/** The domain a login binds to: lowercase, punycode, no www, no port or path. Null when it is not a usable site name. */
export const normalizeDomain = (raw: string): string | null => {
  const host = hostOf(raw.trim());
  if (!host) {return null;}
  const bare = host.startsWith("www.") ? host.slice(4) : host;
  return isPublicSuffix(bare) ? null : bare;
};

/**
 * Whether a page URL may receive the secret bound to `domain`. https only, no userinfo, no port. The host must equal
 * the domain, or be a subdomain of it when the domain is a registrable name (saramin.co.kr covers login.saramin.co.kr;
 * a bound host such as login.saramin.co.kr covers itself only). A suffix that is not a label boundary never matches.
 */
export const urlMatchesDomain = (rawUrl: string, domain: string): boolean => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) {return false;}
  const host = url.hostname.replace(/\.$/, "").toLowerCase();
  if (!host || host.includes(":") || IPV4.test(host)) {return false;}
  const bare = host.startsWith("www.") ? host.slice(4) : host;
  return bare === domain || (isRegistrable(domain) && bare.endsWith(`.${domain}`));
};
