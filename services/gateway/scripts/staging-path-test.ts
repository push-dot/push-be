// Walks the paths of the released app on staging with a throwaway account, then deletes it.
// The requests are in path-shapes.json. Output names paths only: no token, address, id or answer text.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { neon } from "@neondatabase/serverless";

import { frameType, parseSse } from "./staging-bot-smoke.ts";
import { ignored } from "../src/ignored.ts";

export type PathRequest = {
  name: string; method: string; path: string; status: number; fields: Array<string>;
  body?: unknown; raw?: string; auth?: boolean; headers?: Record<string, string | null>;
  /** Writes run in step order, then everything without a step side by side, then steps from 100. */
  step?: number;
  save?: Record<string, string>;
  /** What error.code must say. */
  code?: string;
  /** From this day (YYYY-MM-DD, KST) the request is not sent. */
  until?: string;
  stream?: { reconnect: string };
  /** The name of the chat request whose question and answer this transcript must show. */
  shows?: string;
};
export type Shape = { build: number | Array<number>; headers: Record<string, string>; requests: Array<PathRequest> };
export type Db = (text: string, params: Array<unknown>) => Promise<Array<Record<string, unknown>>>;
export type Options = {
  fetch: typeof fetch; db: Db; origin: string; shapes: Array<Shape>; log: (line: string) => void;
  expectTree?: string; treeOf?: (commit: string) => string; differing?: (from: string, to: string) => Array<string>; limitMs?: number; now?: () => number;
};

const SUBJECT = "path-test-";
const AFTER_STREAM = 100;
const RECONNECTS = 10;
const APPLE_KEYS = "https://appleid.apple.com/auth/keys";
const APPLE_WAIT_MS = 5000;
const CREATE_ACCOUNT = `WITH u AS (INSERT INTO users (id, provider, provider_subject, display_name, locale, created_at) VALUES ($1,'test',$2,'path test','ko',now()) RETURNING id),
  rt AS (INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, revoked_at, created_at, login_at) SELECT $3,u.id,$4,now() + interval '1 hour',NULL,now(),now() FROM u RETURNING id),
  a AS (INSERT INTO access_tokens (id, user_id, token_hash, refresh_token_id, expires_at, created_at) SELECT $5,$1,$6,rt.id,now() + interval '15 minutes',now() FROM rt)
  INSERT INTO bot_access (user_id, status, source, created_at, admitted_at) SELECT u.id,'ADMITTED','STAFF',now(),now() FROM u`;
// Rows that belong to the account go with it; the database queues its files for deletion.
const DELETE_ACCOUNTS = `DELETE FROM users WHERE provider = 'test' AND provider_subject LIKE '${SUBJECT}%' AND (provider_subject = $1 OR created_at < now() - interval '1 hour')`;
const LEFT = "SELECT count(*)::int AS n FROM users WHERE provider = 'test' AND provider_subject = $1";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export function fieldOf(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>(
    (at, key) => (typeof at === "object" && at !== null ? (at as Record<string, unknown>)[key] : undefined), value);
}

const fill = (text: string, vars: Record<string, string>): string =>
  text.replace(/\{(\w+)\}/g, (whole, key: string) => vars[key] ?? whole);

const gitTree = (commit: string): string =>
  execFileSync("git", ["rev-parse", "--verify", `${commit}^{tree}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const gitDiffNames = (from: string, to: string): Array<string> =>
  execFileSync("git", ["diff", "--name-only", from, to], { encoding: "utf8" }).split("\n").filter(Boolean);

type Content = Pick<Options, "fetch" | "origin" | "log" | "expectTree" | "treeOf" | "differing">;
const NAMES_SHOWN = 20;

/** Whether staging's commit has the expected tree; on no, the log names the commit and the files that differ. */
async function runsContent(options: Content, signal: AbortSignal): Promise<boolean> {
  let version = "";
  try {
    const response = await options.fetch(`${options.origin}/health`, { signal });
    version = String(fieldOf(await response.json(), "version") ?? "");
  } catch {
    ignored("told below, like an answer without a commit");
  }
  // The value goes to git, so only a commit hash passes.
  if (!/^[0-9a-f]{7,40}$/.test(version)) {
    options.log("staging's /health names no commit");
    return false;
  }
  try {
    if ((options.treeOf ?? gitTree)(version) === options.expectTree) {return true;}
    const names = (options.differing ?? gitDiffNames)(version, options.expectTree ?? "");
    options.log([`staging runs ${version}; ${names.length} files differ, the first:`, ...names.slice(0, NAMES_SHOWN)].join("\n"));
  } catch {
    options.log(`staging runs ${version}, which cannot be compared in this checkout`);
  }
  return false;
}

/** --only-content: the comparison alone, for a release pull request. No account, no database. */
export async function runContentCheck(options: Content, limitMs = 60_000): Promise<boolean> {
  if (!options.origin.includes("staging")) {
    options.log("refused: STAGING_GATEWAY_ORIGIN is not staging");
    return false;
  }
  if (await runsContent(options, AbortSignal.timeout(limitMs))) {return true;}
  options.log("staging does not run this content");
  return false;
}

function headersOf(shape: Shape, request: PathRequest, vars: Record<string, string>): Headers {
  const headers = new Headers({ Accept: "application/json", ...shape.headers, "User-Agent": "curl/8.5.0" });
  if (request.body !== undefined) {headers.set("Content-Type", "application/json");}
  if (request.method === "POST") {headers.set("Idempotency-Key", randomUUID());}
  if (request.auth !== false) {headers.set("Authorization", `Bearer ${vars.token}`);}
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    if (value === null) {headers.delete(name);} else {headers.set(name, value);}
  }
  return headers;
}

/** The whole frames of a response, also when the connection drops in the middle of it. */
async function framesOf(response: Response) {
  const decoder = new TextDecoder();
  let text = "";
  try {
    for await (const chunk of response.body ?? []) {text += decoder.decode(chunk as Uint8Array, { stream: true });}
  } catch {
    ignored("what arrived before the drop counts, and the reconnect asks for the rest");
  }
  const end = text.replace(/\r\n/g, "\n");
  return parseSse(end.slice(0, end.lastIndexOf("\n\n") + 2));
}

/** Reads until `done`, asking again after the last frame seen, as the app does. */
async function readToDone(
  options: Options, first: Response, headers: Headers, reconnect: string, signal: AbortSignal,
): Promise<boolean> {
  let response = first;
  let seq = "0";
  for (let attempt = 0; attempt <= RECONNECTS && !signal.aborted; attempt += 1) {
    for (const frame of await framesOf(response)) {
      if (frame.id) {seq = frame.id;}
      const type = frameType(frame);
      if (type === "done") {return true;}
      if (type === "error" || type === "cancelled") {return false;}
    }
    const again = new Headers(headers);
    again.delete("Content-Type");
    again.delete("Idempotency-Key");
    response = await options.fetch(`${options.origin}/api/v1/${reconnect.replace("{seq}", seq)}`, { headers: again, signal });
    if (response.status !== 200) {return false;}
  }
  return false;
}

// The web and app sign-in verify RS256 only. A list they cannot use stops a release; an outage at Apple does not.
async function appleKeys(options: Options, signal: AbortSignal): Promise<boolean> {
  let keys: unknown;
  try {
    const response = await options.fetch(APPLE_KEYS, { signal: AbortSignal.any([signal, AbortSignal.timeout(APPLE_WAIT_MS)]) });
    if (!response.ok) {throw new Error("status");}
    keys = fieldOf(await response.json(), "keys");
  } catch {
    options.log("note apple keys: Apple did not answer, not checked");
    return true;
  }
  const good = Array.isArray(keys) && keys.length > 0
    && keys.every((key) => fieldOf(key, "kty") === "RSA" && fieldOf(key, "alg") === "RS256");
  options.log(good ? "ok   apple keys" : "MISS apple keys: not all RSA RS256, or the list is empty");
  return good;
}

type Step = { shape: Shape; request: PathRequest };

async function walk(options: Options, vars: Record<string, string>, signal: AbortSignal): Promise<boolean> {
  const all: Array<Step> = options.shapes.flatMap((shape) => shape.requests.map((request) => ({ shape, request })));
  const questions = new Map(all.map(({ request }) => [request.name, fieldOf(request.body, "text")]));
  let green = true;

  const run = async ({ shape, request }: Step): Promise<void> => {
    if (signal.aborted) {return;}
    const label = Array.isArray(shape.build) ? request.name : `${request.name} (build ${shape.build})`;
    if (request.until && (options.now ?? Date.now)() >= Date.parse(`${request.until}T00:00:00+09:00`)) {
      options.log(`skip ${label} skipped`);
      return;
    }
    const started = Date.now();
    let status = 0;
    const missing: Array<string> = [];
    try {
      const headers = headersOf(shape, request, vars);
      const body = request.raw ?? (request.body === undefined ? undefined : fill(JSON.stringify(request.body), vars));
      const response = await options.fetch(`${options.origin}/api/v1/${fill(request.path, vars)}`,
        { method: request.method, headers, body, signal });
      status = response.status;
      if (status === request.status) {
        if (request.stream) {
          if (!await readToDone(options, response, headers, request.stream.reconnect, signal)) {missing.push("done");}
        } else {
          const json: unknown = status === 204 ? undefined : await response.json();
          missing.push(...request.fields.filter((field) => fieldOf(json, field) === undefined));
          if (request.code && fieldOf(json, "error.code") !== request.code) {missing.push(`error.code=${request.code}`);}
          for (const [key, field] of Object.entries(request.save ?? {})) {
            const value = fieldOf(json, field);
            if (typeof value === "string") {vars[key] = value;}
          }
          if (request.shows) {
            const turns = fieldOf(json, "data");
            const turn = Array.isArray(turns)
              ? turns.find((each) => fieldOf(each, "user.text") === questions.get(request.shows ?? "")) : undefined;
            if (!turn) {missing.push("data.user.text");}
            if (!fieldOf(turn, "assistant.text")) {missing.push("data.assistant.text");}
          }
        }
      }
    } catch {
      missing.push("response");
    }
    if (signal.aborted) {return;}
    const ok = status === request.status && missing.length === 0;
    green &&= ok;
    options.log(ok
      ? `ok   ${label} ${status} ${Date.now() - started}ms`
      : `MISS ${label} expected ${request.status} got ${status} ${Date.now() - started}ms${missing.length ? ` missing ${missing.join(",")}` : ""}`);
  };

  const stepped = all.filter(({ request }) => request.step !== undefined)
    .sort((a, b) => Number(a.request.step) - Number(b.request.step));
  for (const step of stepped.filter(({ request }) => Number(request.step) < AFTER_STREAM)) {await run(step);}
  const [keysGood] = await Promise.all([
    appleKeys(options, signal),
    ...all.filter(({ request }) => request.step === undefined).map(run),
  ]);
  green &&= keysGood;
  for (const step of stepped.filter(({ request }) => Number(request.step) >= AFTER_STREAM)) {await run(step);}
  return green;
}

export async function runPathTest(options: Options): Promise<boolean> {
  const { db, log } = options;
  if (!options.origin.includes("staging")) {
    log("refused: STAGING_GATEWAY_ORIGIN is not staging");
    return false;
  }
  const limitMs = options.limitMs ?? 60_000;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitMs);
  const expired = new Promise<boolean>((resolve) => { controller.signal.addEventListener("abort", () => resolve(false)); });
  const subject = `${SUBJECT}${randomUUID()}`;
  let green = false;

  const work = async (): Promise<boolean> => {
    if (options.expectTree !== undefined && !await runsContent(options, controller.signal)) {
      log("staging does not run this content");
      return false;
    }
    const token = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    await db(CREATE_ACCOUNT, [randomUUID(), subject, randomUUID(), sha256(refreshToken), randomUUID(), sha256(token)]);
    return walk(options, { token, refreshToken, deviceToken: `${SUBJECT}${randomUUID()}` }, controller.signal);
  };

  try {
    green = await Promise.race([work(), expired]);
  } catch {
    log("MISS the run stopped before its end");
  } finally {
    clearTimeout(timer);
    try {
      await db(DELETE_ACCOUNTS, [subject]);
      const [row] = await db(LEFT, [subject]);
      if (Number(row?.n) !== 0) {
        log("MISS clean-up left an account");
        green = false;
      }
    } catch {
      log("MISS clean-up failed");
      green = false;
    }
  }
  if (controller.signal.aborted || Date.now() - started > limitMs) {
    log(`MISS over the ${limitMs / 1000}s limit`);
    green = false;
  }
  return green;
}

async function main(): Promise<void> {
  const at = process.argv.indexOf("--expect-tree");
  // An empty value after the flag must not turn the check off.
  const expectTree = at === -1 ? undefined : process.argv[at + 1] ?? "";
  const origin = (process.env.STAGING_GATEWAY_ORIGIN ?? "").replace(/\/+$/, "");
  const log = (line: string): void => console.log(line);
  if (process.argv.includes("--only-content")) {
    process.exit(await runContentCheck({ fetch, origin, log, expectTree: expectTree ?? "" }) ? 0 : 1);
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {throw new Error("DATABASE_URL is not set");}
  const sql = neon(databaseUrl);
  const green = await runPathTest({
    fetch,
    db: async (text, params) => await sql.query(text, params) as Array<Record<string, unknown>>,
    origin,
    shapes: JSON.parse(readFileSync(new URL("./path-shapes.json", import.meta.url), "utf8")) as Array<Shape>,
    log,
    expectTree,
  });
  // Requests cut off by the limit must not keep the process alive.
  process.exit(green ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
