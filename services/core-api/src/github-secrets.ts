import { github } from "./outside.ts";
import { HttpError } from "./http.ts";
import { asJsonObject } from "./json.ts";
import { seal } from "./sealed-box.ts";
import type { Ctx, JobCtx } from "./types.ts";

/** One Secret name for both paths: the workflow reads only this name. */
export const RUN_SECRET = "PUSH_USER_ANTHROPIC_KEY";

const API = "https://api.github.com";

const request = (ctx: JobCtx, token: string, url: string, init: RequestInit = {}): Promise<Response> =>
  github(ctx)(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "push-core",
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
    },
  });

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {binary += String.fromCharCode(byte);}
  return btoa(binary);
};

const fromBase64 = (value: string): Uint8Array => {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {out[i] = binary.charCodeAt(i);}
  return out;
};

const publicKey = async (ctx: Ctx, token: string, repo: string): Promise<{ keyId: string; key: Uint8Array }> => {
  const res = await request(ctx, token, `${API}/repos/${repo}/actions/secrets/public-key`);
  if (!res.ok) {throw new HttpError(502, "GITHUB_API_ERROR", "could not read the repository secret key");}
  const body = asJsonObject(await res.json());
  const keyId = String(body.key_id ?? "");
  const key = String(body.key ?? "");
  if (!keyId || !key) {throw new HttpError(502, "GITHUB_API_ERROR", "could not read the repository secret key");}
  return { keyId, key: fromBase64(key) };
};

/** Seals `value` to the repository public key and stores it as RUN_SECRET. The value stays in this call. */
export const putRunSecret = async (ctx: Ctx, token: string, repo: string, value: string): Promise<void> => {
  const { keyId, key } = await publicKey(ctx, token, repo);
  const sealed = await seal(key, new TextEncoder().encode(value));
  const body = JSON.stringify({ encrypted_value: toBase64(sealed), key_id: keyId });
  const url = `${API}/repos/${repo}/actions/secrets/${RUN_SECRET}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await request(ctx, token, url, { method: "PUT", body });
    if (res.ok || res.status === 201 || res.status === 204) {return;}
  }
  throw new HttpError(502, "GITHUB_API_ERROR", "could not write the run secret");
};

/** Deletes RUN_SECRET. A missing Secret counts as deleted; two failed attempts return false for the caller to record. */
export const deleteRunSecret = async (ctx: JobCtx, token: string, repo: string): Promise<boolean> => {
  const url = `${API}/repos/${repo}/actions/secrets/${RUN_SECRET}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await request(ctx, token, url, { method: "DELETE" });
    if (res.ok || res.status === 204 || res.status === 404) {return true;}
  }
  return false;
};
