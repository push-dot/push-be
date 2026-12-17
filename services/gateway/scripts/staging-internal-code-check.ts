/**
 * Signs POST /api/v1/internal/code/sessions like push-bot and expects 201 from staging gateway → code-api.
 * Env: CODE_HMAC_SECRET, STAGING_GATEWAY_ORIGIN (vars.CORE_ORIGIN), DEV_USER_ID (uuid, PRO plan on staging).
 */

import { applyCodeHeaders, signCodeRequest } from "../../code-api/src/hmac.ts";
import type { CodeSignInput } from "../../code-api/src/hmac.ts";

const secret = (process.env.CODE_HMAC_SECRET || "").trim();
const origin = (process.env.STAGING_GATEWAY_ORIGIN || "").trim().replace(/\/$/, "");
const defaultDevUser = "00000000-0000-4000-8000-000000000001";
let userId = (process.env.DEV_USER_ID || defaultDevUser).trim().toLowerCase();
const devToken = (process.env.DEV_AUTH_TOKEN || "").trim();

if (!secret || !origin) {
  console.error("missing CODE_HMAC_SECRET or STAGING_GATEWAY_ORIGIN");
  process.exit(1);
}

if (!(process.env.DEV_USER_ID || "").trim() && devToken) {
  const me = await fetch(`${origin}/api/v1/auth/me`, { headers: { authorization: `Bearer ${devToken}` } });
  if (!me.ok) {
    console.error(`GET /auth/me failed: HTTP ${me.status}`);
    process.exit(1);
  }
  const body = (await me.json()) as { data?: { id?: string } };
  userId = (body.data?.id || "").toLowerCase();
}

if (!userId) {
  console.error("missing DEV_USER_ID");
  process.exit(1);
}

const signPath = "/api/v1/internal/code/sessions";
const url = `${origin}${signPath}`;
const key = `staging-check:${Date.now()}`;
// No botId (FK to bots) and no prompt (would start the runner). This only proves gateway → code-api create.
const body = JSON.stringify({ userId, title: "Staging check" });

const input: CodeSignInput = {
  ts: String(Math.floor(Date.now() / 1000)),
  method: "POST",
  path: signPath,
  query: "",
  audience: "internal",
  actAs: userId,
  plan: "PRO",
  idempotencyKey: key,
  nonce: "",
  body,
};

const signed = await signCodeRequest(secret, input);
const headers = new Headers({ "content-type": "application/json" });
applyCodeHeaders(headers, input, signed);

const res = await fetch(url, { method: "POST", headers, body });
const text = await res.text();
let payload: unknown;
try {
  payload = JSON.parse(text);
} catch {
  payload = text;
}

if (res.status !== 201) {
  console.error(`internal code session check failed: HTTP ${res.status}`);
  console.error(JSON.stringify(payload));
  process.exit(1);
}

const data = payload as { data?: { id?: string } };
if (!data?.data?.id) {
  console.error("response missing data.id");
  console.error(JSON.stringify(payload));
  process.exit(1);
}

console.log(`ok: created session ${data.data.id}`);