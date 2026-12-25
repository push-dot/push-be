/** Pure safety rules for browser sessions.
 *
 * These run in the Worker before any browser action, and again on the way out:
 * - a Google site is never opened, and no google.* cookie is loaded or stored;
 * - only the bound site's own cookies/origins are kept;
 * - paying, ordering, withdrawing and account deletion are refused even when approved;
 * - a captcha or extra-auth step stops the action; it is never solved;
 * - where a person signs in (sessions, forms) the browser keeps its default User-Agent; only the page reader
 *   (render.ts) goes by PushBot's name.
 */

import { sha256Hex } from "./hmac.ts";
import type { FormField, FormState, JsonObject, StorageEntry, StorageState } from "./types.ts";

export const GOOGLE_HOST = /(^|\.)google\.[a-z.]+$/i;
export const MAX_FIELDS = 40;
export const MAX_LABEL = 80;
export const MAX_VALUE = 500;

export const FORBIDDEN_WORDS = [
  "탈퇴", "회원탈퇴", "해지", "결제", "구매", "주문", "충전",
  "pay", "buy", "purchase", "order", "checkout", "withdraw", "unsubscribe",
  "delete account", "deactivate",
] as const;

export const CAPTCHA_FRAMES = ["recaptcha", "hcaptcha", "challenges.cloudflare.com"] as const;
export const CAPTCHA_TEXT = ["보안문자", "자동입력 방지", "i'm not a robot"] as const;
export const EXTRA_AUTH_TEXT = ["2단계 인증", "추가 인증", "본인 확인"] as const;

/** Labels whose value is never read into a snapshot or an approval card. */
export const SENSITIVE_LABEL_WORDS = [
  "주민등록", "주민번호", "계좌", "카드번호", "비밀번호", "인증번호",
  "password", "one-time-code", "account number", "routing number", "cvv", "cvc",
] as const;

export const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStorageEntry = (value: unknown): value is StorageEntry => isRecord(value);

export const isGoogleHost = (host: string): boolean => GOOGLE_HOST.test(host);

export const isSiteHost = (host: string, domain: string): boolean =>
  host === domain || host.endsWith(`.${domain}`);

const ipv4Bytes = (host: string): Array<number> | null => {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) {return null;}
  const bytes = match.slice(1).map(Number);
  return bytes.every((part) => part <= 255) ? bytes : null;
};

const isPrivateIPv4 = (bytes: Array<number>): boolean => {
  const [a, b] = bytes;
  return a === 0 || a === 10 || a === 127
    || (a === 100 && (b & 0xc0) === 64)
    || (a === 169 && b === 254)
    || (a === 172 && (b & 0xf0) === 16)
    || (a === 192 && b === 168)
    || a >= 224;
};

const ipv6Bytes = (host: string): Array<number> | null => {
  let text = host;
  if (text.includes(".")) {
    const colon = text.lastIndexOf(":");
    if (colon < 0) {return null;}
    const v4 = ipv4Bytes(text.slice(colon + 1));
    if (!v4) {return null;}
    text = `${text.slice(0, colon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) {return null;}
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 ? left.length !== 8 : left.length + right.length > 7) {return null;}
  const groups = [
    ...left,
    ...Array<string>(8 - left.length - right.length).fill("0"),
    ...right,
  ];
  const bytes: Array<number> = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) {return null;}
    const value = Number.parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }
  return bytes;
};

const isPrivateIPv6 = (bytes: Array<number>): boolean => {
  if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isPrivateIPv4(bytes.slice(12));
  }
  if (bytes.slice(0, 15).every((byte) => byte === 0)) {
    return bytes[15] === 0 || bytes[15] === 1;
  }
  return (bytes[0] & 0xfe) === 0xfc || (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80);
};

/** Private, loopback, link-local and metadata destinations a browser action must not reach. */
export const isPrivateHost = (host: string): boolean => {
  const name = (host || "").trim().toLowerCase().replace(/\.$/, "");
  if (!name) {return false;}
  const v4 = ipv4Bytes(name);
  if (v4) {return isPrivateIPv4(v4);}
  if (name.includes(":")) {
    const v6 = ipv6Bytes(name);
    return v6 ? isPrivateIPv6(v6) : false;
  }
  return name === "localhost" || name.endsWith(".localhost")
    || name.endsWith(".internal") || name.endsWith(".local");
};

/** A host in one comparable form, or null. A look-alike with a non-ASCII letter becomes punycode. */
export function normalizeDomain(raw: unknown): string | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) {return null;}
  let url: URL;
  try {
    url = new URL(text.includes("://") ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) {return null;}
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || !/^[a-z0-9.-]+$/.test(host)) {return null;}
  if (isGoogleHost(host)) {return null;}
  return host;
}

/** A destination path for an action the owner never delegates: /checkout, /payment, ... */
export function forbiddenPath(url: string): boolean {
  const text = (url || "").trim();
  if (!text) {return false;}
  let path: string;
  try {
    path = new URL(text.startsWith("/") ? `https://site.invalid${text}` : text.includes("://") ? text : `https://${text}`).pathname;
  } catch {
    return false;
  }
  const low = path.toLowerCase();
  return FORBIDDEN_WORDS.some((word) => low.includes(word));
}

/** An action the owner never delegates, even with an approval card. */
export function forbiddenAction(label: string, url = ""): boolean {
  const low = (label || "").replaceAll(/\s+/g, " ").trim().toLowerCase();
  return FORBIDDEN_WORDS.some((word) => low.includes(word)) || forbiddenPath(url);
}

const cookieHost = (raw: unknown): string | null => {
  if (typeof raw !== "string") {return null;}
  const host = raw.trim().replace(/^\.+/, "").replace(/\.$/, "").toLowerCase();
  return host || null;
};

const originHost = (raw: unknown): string | null => {
  if (typeof raw !== "string") {return null;}
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") {return null;}
    return url.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
};

export function normalizeStorageState(state: unknown): StorageState {
  const raw = isRecord(state) ? state : {};
  const cookies: Array<unknown> = Array.isArray(raw.cookies) ? raw.cookies : [];
  const origins: Array<unknown> = Array.isArray(raw.origins) ? raw.origins : [];
  return {
    cookies: cookies.filter(isStorageEntry),
    origins: origins.filter(isStorageEntry),
  };
}

/** Only this site's cookies and https origins leave the browser. Google never does. */
export function filterStorageState(state: unknown, domain: string): StorageState {
  const raw = isRecord(state) ? state : {};
  const cookies: Array<unknown> = Array.isArray(raw.cookies) ? raw.cookies : [];
  const origins: Array<unknown> = Array.isArray(raw.origins) ? raw.origins : [];
  return {
    cookies: cookies.filter((cookie): cookie is StorageEntry => {
      if (!isStorageEntry(cookie)) {return false;}
      const host = cookieHost(cookie.domain);
      return host !== null && !isGoogleHost(host) && isSiteHost(host, domain);
    }),
    origins: origins.filter((entry): entry is StorageEntry => {
      if (!isStorageEntry(entry)) {return false;}
      const host = originHost(entry.origin);
      return host !== null && !isGoogleHost(host) && isSiteHost(host, domain);
    }),
  };
}

/** Browser Run guardrails: apex and subdomains, nothing else. */
export const allowedDomainsFor = (domain: string): Array<string> => [domain, `*.${domain}`];

export function detectBlocker(text: string, frameSrcs: Array<string>): "captcha" | "extra_auth" | null {
  for (const src of frameSrcs) {
    const low = src.toLowerCase();
    if (CAPTCHA_FRAMES.some((mark) => low.includes(mark))) {return "captcha";}
  }
  const low = (text || "").toLowerCase();
  if (CAPTCHA_TEXT.some((word) => low.includes(word))) {return "captcha";}
  if (EXTRA_AUTH_TEXT.some((word) => (text || "").includes(word))) {return "extra_auth";}
  return null;
}

export const sensitiveLabel = (label: string): boolean => {
  const low = (label || "").toLowerCase();
  return SENSITIVE_LABEL_WORDS.some((word) => low.includes(word));
};

/** Normalize a driver's form reading: secrets keep only presence/length, values never survive. */
export function sanitizeForm(raw: unknown): FormState {
  const input = isRecord(raw) ? raw : {};
  const url = typeof input.url === "string" ? input.url : "";
  const fields: Array<unknown> = Array.isArray(input.fields) ? input.fields : [];
  const out: Array<FormField> = [];
  for (const item of fields.slice(0, MAX_FIELDS)) {
    if (!isRecord(item)) {continue;}
    const row = item;
    const label = String(row.label ?? "").replaceAll(/\s+/g, " ").trim().slice(0, MAX_LABEL);
    if (!label) {continue;}
    const rawKind = String(row.kind ?? "text");
    const secret = rawKind === "secret" || sensitiveLabel(label);
    const kind: FormField["kind"] = secret
      ? "secret"
      : rawKind === "select" ? "select" : rawKind === "check" ? "check" : "text";
    const value = String(row.value ?? "").slice(0, MAX_VALUE);
    if (secret) {
      const present = row.present === true || value !== "";
      const length = typeof row.length === "number" && Number.isFinite(row.length)
        ? Math.max(0, Math.min(1000, Math.floor(row.length)))
        : value.length;
      out.push({ label, kind, value: present ? "••••" : "", present, length });
    } else {
      out.push({ label, kind, value });
    }
  }
  return { url, fields: out };
}

/** Stable bytes for the same form state, so a change after approval is detectable. */
export const canonicalForm = (form: FormState): string => JSON.stringify({
  url: form.url,
  fields: form.fields.map((f) => (
    f.kind === "secret"
      ? { label: f.label, kind: f.kind, value: f.value, present: f.present === true, length: f.length ?? 0 }
      : { label: f.label, kind: f.kind, value: f.value }
  )),
});

export const formHash = async (form: FormState): Promise<string> =>
  sha256Hex(new TextEncoder().encode(canonicalForm(form)));

/** The page as the model sees it. Input values are never read except non-secret form values. */
export const PAGE_TEXT_JS = `() => {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-10_0000px;top:0;width:1000px;';
  const clone = document.body.cloneNode(true);
  clone.querySelectorAll('input, textarea, select, script, style, noscript, template')
    .forEach(el => el.remove());
  host.appendChild(clone);
  document.documentElement.appendChild(host);
  const text = host.innerText || '';
  host.remove();
  return text;
}`;

export const IFRAME_SRCS_JS = `() => Array.from(document.querySelectorAll('iframe'))
  .map(frame => frame.getAttribute('src') || '')`;

export const ELEMENTS_JS = `() => {
  const pick = value => typeof value === 'string' && value.trim() ? value : '';
  const labelOf = el => {
    const tag = el.tagName.toLowerCase();
    const named = pick(el.getAttribute('aria-label')) || pick(el.getAttribute('placeholder'))
      || pick(el.getAttribute('name'));
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return named;
    return pick(el.getAttribute('aria-label')) || pick(el.innerText)
      || pick(el.getAttribute('placeholder')) || pick(el.getAttribute('name'));
  };
  const out = [];
  for (const el of document.querySelectorAll('a, button, input, textarea, select, [role=button]')) {
    if (out.length >= 60) break;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    const tag = el.tagName.toLowerCase();
    const role = tag === 'a' ? 'link' : (tag === 'input' || tag === 'textarea' || tag === 'select') ? 'input' : 'button';
    el.setAttribute('data-push-idx', String(out.length));
    const entry = { i: out.length, role, label: labelOf(el).replace(/\\s+/g, ' ').trim().slice(0, 80) };
    if (role === 'input') {
      const type = (el.getAttribute('type') || '').toLowerCase();
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      entry.field = type === 'password' || ac.includes('one-time-code') || ac.startsWith('cc-')
        ? 'secret'
        : type === 'file' ? 'file' : 'other';
    }
    out.push(entry);
  }
  return out;
}`;

/** Reads form values. Secret values stay in the page: only presence and length come back. */
export const FORM_JS = `() => {
  const pick = value => typeof value === 'string' && value.trim() ? value : '';
  const labelOf = el => {
    const tag = el.tagName.toLowerCase();
    const named = pick(el.getAttribute('aria-label')) || pick(el.getAttribute('placeholder'))
      || pick(el.getAttribute('name'));
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return named;
    return pick(el.getAttribute('aria-label')) || pick(el.innerText)
      || pick(el.getAttribute('placeholder')) || pick(el.getAttribute('name'));
  };
  const sensitiveWords = ${JSON.stringify(SENSITIVE_LABEL_WORDS)};
  const isSecret = (el, label) => {
    const type = (el.getAttribute('type') || '').toLowerCase();
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (type === 'password' || ac.includes('one-time-code') || ac.startsWith('cc-')) return true;
    const low = (label + ' ' + (el.getAttribute('name') || '') + ' ' + (el.id || '')).toLowerCase();
    return sensitiveWords.some(word => low.includes(word));
  };
  const fields = [];
  for (const el of document.querySelectorAll('input, textarea, select')) {
    if (fields.length >= ${MAX_FIELDS}) break;
    if (el.disabled) continue;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (['hidden', 'submit', 'button', 'image', 'file', 'reset'].includes(type)) continue;
    const label = labelOf(el).replace(/\\s+/g, ' ').trim().slice(0, ${MAX_LABEL});
    if (!label) continue;
    const secret = isSecret(el, label);
    let value = '';
    if (tag === 'select') value = el.options[el.selectedIndex] ? el.options[el.selectedIndex].label : '';
    else if (type === 'checkbox' || type === 'radio') value = el.checked ? 'checked' : 'unchecked';
    else value = el.value || '';
    const kind = secret ? 'secret' : tag === 'select' ? 'select'
      : (type === 'checkbox' || type === 'radio') ? 'check' : 'text';
    const entry = { label, kind, value: secret ? (value ? '••••' : '') : String(value).slice(0, ${MAX_VALUE}) };
    if (secret) { entry.present = !!value; entry.length = String(value).length; }
    fields.push(entry);
  }
  return { url: location.href, fields };
}`;

export const MASK_SELECTORS = [
  'input[type="password" i]',
  'input[autocomplete~="one-time-code"]',
  'input[autocomplete^="cc-"]',
] as const;

/** Extra masked fields found by label (주민등록/계좌/카드번호). */
export const MASK_BY_LABEL_JS = `() => {
  const words = ${JSON.stringify(SENSITIVE_LABEL_WORDS)};
  let count = 0;
  for (const el of document.querySelectorAll('input, textarea')) {
    const label = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('placeholder') || '')
      + ' ' + (el.getAttribute('name') || '') + ' ' + (el.id || '')).toLowerCase();
    if (words.some(word => label.includes(word))) {
      el.setAttribute('data-push-mask', '1');
      count += 1;
    }
  }
  return count;
}`;