/**
 * Internal routes code-api calls, as the session user, around one Code run. They hand out a model key
 * and a GitHub installation token, so they never run for a user's own bearer token: core accepts them
 * only with the internal secret and x-push-act-as (handler.ts routes them before the public flow).
 *
 * POST /api/v1/internal/code-runs                   reserve credits, mint the repo token (alongside)
 * POST /api/v1/internal/code-runs/{id}/key           issue the run's OpenRouter key capped at its reservation, once
 * POST /api/v1/internal/code-runs/{id}/own-key       the user's own API key for one model call of a run on it (code-keys.ts)
 * POST /api/v1/internal/code-runs/{id}/settle        end the run; its key's spend and the container time are charged after (run-settle.ts)
 * POST /api/v1/internal/code-runs/{id}/pull-request  open (or find) the pull request for the run's branch
 * POST /api/v1/internal/code-runs/{id}/push-token    mint a repository token to push the run's approved publish
 * POST /api/v1/internal/code-runs/{id}/changes       whether the run left changes the person can approve
 * POST /api/v1/internal/code-runs/lost               a session's runner is gone, or the person stopped its run
 *
 * push-token and pull-request act as the user (their GitHub App user token, refreshed as needed) when they
 * authorized the app, else as the app (a scoped installation token); both answers say which in `as`.
 * The user token cannot be scoped per call, so these two routes are the only ones that hand it out
 * (code-actions.ts uses it too, but inside core: the token never leaves it).
 */

import { github } from "../outside.ts";
import { requireAgentConsent } from "../agent-consent.ts";
import { strictBody, strictObject } from "../body.ts";
import type { Body } from "../body.ts";
import { CODE_MODEL_MICRO_PER_1M, CONTAINER_MICRO_PER_100_SECONDS, DEFAULT_CONTAINER_INSTANCE, codeRunCostMicro, containerCostMicro, containerHoldMicro } from "../code-run-prices.ts";
import type { CodeRunUsage } from "../code-run-prices.ts";
import { markKeyRefused, ownRunKey, requireOwnKey } from "../code-keys.ts";
import type { KeyCompany } from "../code-keys.ts";
import { KEY_SOURCE, codeUse, purchasedLeft } from "../code-limits.ts";
import type { KeyOwner } from "../code-limits.ts";
import { RUN_CHARGE_RULE } from "../credit-multiplier.ts";
import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { HttpError, data, fieldError, requireUuid } from "../http.ts";
import { lockOwner } from "../billing/credits.ts";
import type { JsonObject } from "../json.ts";
import { issueRunKey } from "../openrouter-keys.ts";
import { userAccessToken } from "../github-user.ts";
import { RUN_CAP_MICRO, grantedAvailableMicro } from "../project-run-credits.ts";
import { chargeRun, dropRunKey, endRun, freeLostRun, kstDayStart, setDelivers, settleLeftRuns, closeSoon } from "../run-settle.ts";
import type { Ctx } from "../types.ts";
import { CODE_PUSH, CONTENTS_READ, PULL_REQUEST_WRITE, installationToken } from "./github-app.ts";
import type { TokenScope } from "./github-app.ts";
import { ignored } from "../ignored.ts";

export const CODE_RUNS = "/api/v1/internal/code-runs";

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH = /^push\/code-[0-9a-f]{8}$/;
const BASE_BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
/** Blank runs a user gets free per KST day; the rest are charged as usual. */
const FREE_BLANK_RUNS = 3;

/**
 * How many of the user's runs already ended blank and free today. A stale settle at zero key spend
 * also has settled_micro 0, but it leaves input_tokens NULL, as does a run the provider refused.
 */
const freeBlankRunsToday = async (q: Query, userId: string, since: string): Promise<number> => {
  const row = await one(q,
    `SELECT count(*)::int AS n FROM code_run_credits
      WHERE user_id = $1 AND status = 'SETTLED' AND settled_micro = 0 AND input_tokens IS NOT NULL AND lost_free IS NOT TRUE AND updated_at >= $2`,
    [userId, since]);
  return Number(row?.n ?? 0);
};

const INSTALLATION = "SELECT installation_id FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1";

const withTransaction = async <T>(ctx: Ctx, work: (q: Query) => Promise<T>): Promise<T> =>
  ctx.deps.transaction ? ctx.deps.transaction(work) : work(ctx.deps.query);

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const repoOf = (value: unknown): string | null => {
  if (value === null || value === undefined) {return null;}
  const repo = String(value);
  if (!REPO_NAME.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) {
    throw fieldError("repoFullName", "must be owner/name");
  }
  return repo;
};

const installationIdOf = async (ctx: Ctx): Promise<number> => {
  const row = await one(ctx.deps.query, INSTALLATION, [ctx.user.id]);
  const id = Number(row?.installation_id);
  if (!row || !Number.isSafeInteger(id) || id <= 0) {throw new HttpError(409, "GITHUB_NOT_CONNECTED", "connect GitHub first");}
  return id;
};

type Permissions = NonNullable<TokenScope["permissions"]>;

export interface PublishToken {
  token: string;
  as: "user" | "app";
}

/** The user's own token when they authorized the app, else the installation token scoped to the repository. */
export const publishToken = async (ctx: Ctx, repo: string, permissions: Permissions): Promise<PublishToken> => {
  const installationId = await installationIdOf(ctx);
  const user = await userAccessToken(ctx, ctx.user.id);
  if (user) {return { token: user, as: "user" };}
  return { token: await installationToken(ctx, installationId, { repo, permissions }), as: "app" };
};

const release = (ctx: Ctx, runId: string) =>
  query(ctx.deps.query, "UPDATE code_run_credits SET status = 'RELEASED', updated_at = $2 WHERE run_id = $1 AND status = 'RESERVED'",
    [runId, ctx.now.toISOString()]);

type Reserved = { amount: bigint; purchased: boolean };

const reserve = (ctx: Ctx, input: { runId: string; sessionId: string; model: string; ownKey: KeyCompany | null; instance: string }): Promise<Reserved> => {
  const owner: KeyOwner = input.ownKey ? "OWN" : "PUSH";
  const cap = input.ownKey ? containerHoldMicro(input.instance) : RUN_CAP_MICRO.get(ctx.user.plan.toUpperCase()) ?? 0n;
  return withTransaction(ctx, async (q) => {
    const available = await grantedAvailableMicro(q, ctx.user.id, ctx.user.plan, ctx.now);
    const { blocked, from } = await codeUse(q, ctx.env, ctx.user.id, ctx.user.plan, ctx.now, owner);
    const left = available > 0n && blocked?.reason === "USED" ? await purchasedLeft(q, ctx.env, ctx.user.id, available) : 0n;
    const purchased = left > 0n;
    if (available > 0n && blocked && !purchased) {throw new HttpError(429, "CODE_LIMIT_REACHED", "the Code limit is reached", { ...blocked, keySource: KEY_SOURCE[owner] });}
    const most = purchased ? left : available;
    const amount = most < cap ? most : cap;
    if (amount <= 0n) {throw new HttpError(402, "INSUFFICIENT_CREDITS", "insufficient credits");}
    const now = ctx.now.toISOString();
    const row = await one(q,
      `INSERT INTO code_run_credits (run_id, session_id, user_id, model, amount_micro, status, charge_rule, created_at, updated_at, five_hours_from, week_from, from_purchased, own_key)
       VALUES ($1, $2, $3, $4, $5, 'RESERVED', $7, $6, $6, $8, $9, $10, $11)
       ON CONFLICT (run_id) DO NOTHING RETURNING amount_micro`,
      [input.runId, input.sessionId, ctx.user.id, input.model, amount.toString(), now, RUN_CHARGE_RULE,
        purchased ? null : from.FIVE_HOURS.toISOString(), purchased ? null : from.WEEK.toISOString(), purchased, input.ownKey]);
    if (!row) {throw new HttpError(409, "RUN_ALREADY_RESERVED", "this run already reserved credits");}
    return { amount, purchased };
  });
};

const startRun = async (ctx: Ctx): Promise<Response> => {
  const body = await strictBody(ctx.request, {
    runId: { kind: "uuid", required: true },
    sessionId: { kind: "uuid", required: true },
    model: { kind: "str", required: true },
    repoFullName: { kind: "str", nullable: true },
    ownKey: { kind: "bool" },
    instance: { kind: "str" },
  });
  const runId = String(body.values.runId);
  const sessionId = String(body.values.sessionId);
  const model = String(body.values.model);
  if (!CODE_MODEL_MICRO_PER_1M.has(model)) {throw fieldError("model", "is not a Code model");}
  const instance = pricedInstance(body);
  await requireAgentConsent(ctx, { ownFiles: false });
  const ownKey = body.present.has("ownKey") && body.values.ownKey === true ? await requireOwnKey(ctx, model) : null;
  const repo = repoOf(body.values.repoFullName);
  // Steps of the start in ms, for the run's timing record (code-api agent.ts). Holds no secret.
  const timingMs: JsonObject = {};
  let mark = Date.now();
  const lap = (step: string): void => {
    const now = Date.now();
    timingMs[step] = now - mark;
    mark = now;
  };
  const installing = repo ? installationIdOf(ctx) : Promise.resolve(null);
  // Read alongside the session, but awaited after its checks so they still answer first.
  installing.catch(() => ignored("awaited below"));
  const session = await one(ctx.deps.query,
    "SELECT repo_full_name FROM code.code_sessions WHERE id = $1 AND owner_user_id = $2", [sessionId, ctx.user.id]);
  if (!session) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if ((session.repo_full_name ? String(session.repo_full_name) : null) !== repo) {throw fieldError("repoFullName", "is not this session's repository");}
  const installationId = await installing;
  lap("lookup");
  // The repository token is minted while credits are reserved. A failed reservation drops it unread;
  // a failed mint is awaited in the try below, which releases the reservation.
  const minted = Date.now();
  const minting = repo && installationId !== null
    ? installationToken(ctx, installationId, { repo, permissions: CONTENTS_READ }).then((token) => {
      timingMs.github = Date.now() - minted;
      return token;
    })
    : Promise.resolve(null);
  minting.catch(() => ignored("awaited below, or dropped with a failed reservation"));
  await settleLeftRuns(ctx, ctx.user.id);
  lap("stale");
  const reserved = await reserve(ctx, { runId, sessionId, model, ownKey, instance });
  lap("reserve");
  try {
    const githubToken = await minting;
    return data(201, { runId, reservedMicro: reserved.amount.toString(), purchasedCredits: reserved.purchased, githubToken, timingMs }, ctx.rid);
  } catch (error) {
    await release(ctx, runId);
    throw error;
  }
};

/**
 * Issues the run's OpenRouter key, capped at its reservation, at most once. A run that already has a key,
 * or is no longer reserved, gets 409: the key is never handed out twice. A failure revokes any key and
 * releases the reservation, like a failed start.
 */
const issueKey = async (ctx: Ctx, runId: string): Promise<Response> => {
  await strictBody(ctx.request, {});
  const began = Date.now();
  // Claims the key slot: '' marks a key being issued until its hash is stored (run-settle.ts reads '' as no key).
  const claimed = await one(ctx.deps.query,
    `UPDATE code_run_credits SET managed_key_hash = '', updated_at = $3
      WHERE run_id = $1 AND user_id = $2 AND status = 'RESERVED' AND managed_key_hash IS NULL AND own_key IS NULL
      RETURNING amount_micro`,
    [runId, ctx.user.id, ctx.now.toISOString()]);
  if (!claimed) {
    const row = await runRow(ctx, runId);
    if (row.own_key) {throw new HttpError(409, "CONFLICT", "this run uses the user's own API key");}
    if (String(row.status) === "RESERVED") {throw new HttpError(409, "RUN_KEY_ISSUED", "this run already has a key");}
    throw new HttpError(409, "RUN_NOT_RESERVED", "this run is no longer reserved");
  }
  let hash = "";
  try {
    const issued = await issueRunKey(ctx, runId, BigInt(String(claimed.amount_micro)), async (made) => {
      hash = made;
      await query(ctx.deps.query, "UPDATE code_run_credits SET managed_key_hash = $2, updated_at = $3 WHERE run_id = $1",
        [runId, made, ctx.now.toISOString()]);
    });
    return data(201, { runId, openrouterKey: issued.key, timingMs: { key: Date.now() - began } }, ctx.rid);
  } catch (error) {
    if (hash) {await dropRunKey(ctx, "code_run", runId, hash);}
    await release(ctx, runId);
    throw error;
  }
};

const usageOf = (body: Body): CodeRunUsage => {
  const usage = strictObject(body.values.usage, {
    input: { kind: "int", required: true },
    output: { kind: "int", required: true },
    reasoning: { kind: "int", required: true },
    cacheRead: { kind: "int", required: true },
    cacheWrite: { kind: "int", required: true },
  }).values;
  const out = {
    input: Number(usage.input), output: Number(usage.output), reasoning: Number(usage.reasoning),
    cacheRead: Number(usage.cacheRead), cacheWrite: Number(usage.cacheWrite),
  };
  for (const [key, value] of Object.entries(out)) {
    if (value < 0 || !Number.isSafeInteger(value)) {throw fieldError(`usage.${key}`, "must be a non-negative integer");}
  }
  return out;
};

const runRow = async (ctx: Ctx, runId: string) => {
  const row = await one(ctx.deps.query,
    `SELECT r.model, r.status, r.settled_micro, r.managed_key_hash, r.key_revoked, r.created_at, r.own_key, s.repo_full_name
       FROM code_run_credits r JOIN code.code_sessions s ON s.id = r.session_id
      WHERE r.run_id = $1 AND r.user_id = $2`,
    [runId, ctx.user.id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return row;
};

/** The container size the run uses. A runner that sends none ran standard-2. */
const pricedInstance = (body: Body): string => {
  const instance = body.present.has("instance") ? String(body.values.instance) : DEFAULT_CONTAINER_INSTANCE;
  if (!CONTAINER_MICRO_PER_100_SECONDS.has(instance)) {throw fieldError("instance", "is not a priced container instance");}
  return instance;
};

const settleRun = async (ctx: Ctx, runId: string): Promise<Response> => {
  const body = await strictBody(ctx.request, {
    usage: { kind: "object", required: true },
    instance: { kind: "str" },
    waive: { kind: "bool" },
    keyRefused: { kind: "bool" },
    providerRefused: { kind: "bool" },
    lost: { kind: "bool" },
    changes: { kind: "bool" },
  });
  const usage = usageOf(body);
  const instance = pricedInstance(body);
  const waive = body.present.has("waive") && body.values.waive === true;
  const row = await runRow(ctx, runId);
  const model = String(row.model);
  // The user pays the company of an own key; such a run only costs its container time.
  const ownKey = row.own_key !== null && row.own_key !== undefined;
  const tokens = ownKey ? 0n : codeRunCostMicro(model, usage);
  // The reservation is made when the run starts, so start to settle is the time its container was active.
  const container = containerCostMicro(ctx.now.getTime() - new Date(String(row.created_at)).getTime(), instance);
  if (tokens === null || container === null) {throw new HttpError(500, "INTERNAL", "internal error");}
  const run = { id: runId, userId: ctx.user.id };
  const counted = { ...usage, output: usage.output + usage.reasoning };
  // Our own OpenRouter account refused the run before any answer: free, with no daily limit.
  const refused = body.present.has("providerRefused") && body.values.providerRefused === true && !ownKey
    && Object.values(usage).every((count) => count === 0);
  // A stage call that did not arrive is made up for here.
  if (body.present.has("changes") && body.values.changes === true) {await setDelivers(ctx, run, true);}
  // The run's container was lost through our fault.
  if (!refused && body.present.has("lost") && body.values.lost === true && await freeLostRun(ctx, run, "container_gone", counted, container)) {
    return data(200, { runId, status: "SETTLED", chargedMicro: "0", lostFree: true }, ctx.rid);
  }
  const free = (refused || waive) && await withTransaction(ctx, async (q) => {
    await lockOwner(q, "PERSONAL", ctx.user.id);
    if (!refused && await freeBlankRunsToday(q, ctx.user.id, kstDayStart(ctx.now).toISOString()) >= FREE_BLANK_RUNS) {return false;}
    // A free blank run keeps its token counts in both rows, so our own cost stays visible.
    if (!await endRun({ env: ctx.env, deps: { ...ctx.deps, query: q } }, "code_run", run, counted, { table: 0n, container: 0n })) {return false;}
    // No token count: freeBlankRunsToday leaves such a row out.
    if (refused) {await query(q, "UPDATE code_run_credits SET input_tokens = NULL WHERE run_id = $1", [runId]);}
    return await chargeRun(q, "code_run", runId, { model: 0n, container: 0n }, ctx.now) !== null;
  });
  if (free) {
    const hash = String(row.managed_key_hash ?? "");
    if (hash) {await dropRunKey(ctx, "code_run", runId, hash);}
    return data(200, { runId, status: "SETTLED", chargedMicro: "0" }, ctx.rid);
  }
  if (ownKey) {
    if (body.present.has("keyRefused") && body.values.keyRefused === true) {await markKeyRefused(ctx, runId);}
    // No number of ours is still open, so it is charged now.
    const charged = await withTransaction(ctx, async (q) => {
      await lockOwner(q, "PERSONAL", ctx.user.id);
      await endRun({ env: ctx.env, deps: { ...ctx.deps, query: q } }, "code_run", run, counted, { table: 0n, container });
      return chargeRun(q, "code_run", runId, { model: 0n, container }, ctx.now);
    });
    return data(200, { runId, status: "SETTLED", chargedMicro: String(charged ?? row.settled_micro ?? "0") }, ctx.rid);
  }
  // The job charges the run when the number of its key is final (run-settle.ts).
  const ended = await endRun(ctx, "code_run", run, counted, { table: tokens, container });
  if (ended) {closeSoon(ctx, "code_run", runId);}
  return data(200, { runId, status: ended ? "ENDED" : String(row.status), chargedMicro: String(row.settled_micro ?? "0") }, ctx.rid);
};

const githubHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "content-type": "application/json",
  "user-agent": "push-core",
  "x-github-api-version": "2022-11-28",
});

const openPullRequest = async (ctx: Ctx, runId: string): Promise<Response> => {
  const body = await strictBody(ctx.request, {
    head: { kind: "str", required: true },
    base: { kind: "str", required: true },
    title: { kind: "str", required: true },
    body: { kind: "str", required: true },
  });
  const head = String(body.values.head);
  const base = String(body.values.base);
  const title = String(body.values.title).trim();
  if (!BRANCH.test(head)) {throw fieldError("head", "must be the run's push/code branch");}
  if (!BASE_BRANCH.test(base) || base.includes("..")) {throw fieldError("base", "must be a branch name");}
  if (!title || title.length > 256) {throw fieldError("title", "must be 1-256 characters");}
  const text = String(body.values.body);
  if (text.length > 60_000) {throw fieldError("body", "must be at most 60000 characters");}
  const row = await runRow(ctx, runId);
  const repo = row.repo_full_name ? String(row.repo_full_name) : "";
  if (!repo) {throw new HttpError(409, "REPO_REQUIRED", "this session has no repository");}
  const { token, as } = await publishToken(ctx, repo, PULL_REQUEST_WRITE);
  const http = github(ctx);
  const res = await http(`https://api.github.com/repos/${repo}/pulls`, {
    method: "POST",
    headers: githubHeaders(token),
    body: JSON.stringify({ title, head, base, body: text }),
  });
  if (res.ok) {
    const opened: unknown = await res.json();
    const url = isObject(opened) ? String(opened.html_url ?? "") : "";
    if (url) {return data(201, { url, as }, ctx.rid);}
    throw new HttpError(502, "GITHUB_API_ERROR", "could not open the pull request");
  }
  // 422: a pull request for this branch is already open. Hand that one back.
  if (res.status === 422) {
    const owner = repo.split("/")[0];
    const open = await http(`https://api.github.com/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}`, {
      headers: githubHeaders(token),
    });
    const list: unknown = open.ok ? await open.json() : null;
    const first: unknown = Array.isArray(list) ? list[0] : null;
    const url = isObject(first) ? String(first.html_url ?? "") : "";
    if (url) {return data(200, { url, as }, ctx.rid);}
  }
  if (res.status === 404) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  console.error("pull request open failed", { repo, status: res.status });
  throw new HttpError(502, "GITHUB_API_ERROR", "could not open the pull request");
};

/** The user approved the run's changes: a token to push its branch (theirs, or the app's for that one repository). */
const pushToken = async (ctx: Ctx, runId: string): Promise<Response> => {
  await strictBody(ctx.request, {});
  const row = await runRow(ctx, runId);
  const repo = row.repo_full_name ? String(row.repo_full_name) : "";
  if (!repo) {throw new HttpError(409, "REPO_REQUIRED", "this session has no repository");}
  const { token, as } = await publishToken(ctx, repo, CODE_PUSH);
  await setDelivers(ctx, { id: runId, userId: ctx.user.id }, true);
  return data(200, { githubToken: token, as }, ctx.rid);
};

const changes = async (ctx: Ctx, runId: string): Promise<Response> => {
  const body = await strictBody(ctx.request, { ready: { kind: "bool", required: true } });
  await runRow(ctx, runId);
  await setDelivers(ctx, { id: runId, userId: ctx.user.id }, body.values.ready === true);
  return data(200, { runId }, ctx.rid);
};

/**
 * Nobody runs the session's latest run any more. With `stopped` the person pressed stop, so it is charged as usual;
 * else it is free when it may be. `changes` says the run stopped with something to approve.
 */
const lostRun = async (ctx: Ctx): Promise<Response> => {
  const body = await strictBody(ctx.request, { sessionId: { kind: "uuid", required: true }, stopped: { kind: "bool" } });
  const row = await one(ctx.deps.query,
    "SELECT run_id, delivers, status, ended_at, lost_at FROM code_run_credits WHERE session_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1",
    [String(body.values.sessionId), ctx.user.id]);
  // Nothing was reserved, so nothing is charged.
  if (!row) {return data(200, { free: true, changes: false }, ctx.rid);}
  // A run that ended and was never found lost is an earlier one: the lost run reserved nothing, so nothing is said of cost or changes.
  if (!row.lost_at && (row.ended_at || row.status !== "RESERVED")) {return data(200, { free: false, changes: false }, ctx.rid);}
  const run = { id: String(row.run_id), userId: ctx.user.id };
  if (body.present.has("stopped") && body.values.stopped === true) {
    await query(ctx.deps.query, "UPDATE code_run_credits SET stopped = true WHERE run_id = $1 AND status = 'RESERVED' AND ended_at IS NULL", [run.id]);
    return data(200, { free: false, changes: row.delivers === true }, ctx.rid);
  }
  return data(200, { free: await freeLostRun(ctx, run, "runner_gone"), changes: row.delivers === true }, ctx.rid);
};

export const dispatchCodeRuns = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (ctx.request.method !== "POST") {return null;}
  if (path === CODE_RUNS) {return startRun(ctx);}
  if (path === `${CODE_RUNS}/lost`) {return lostRun(ctx);}
  const match = path.match(/^\/api\/v1\/internal\/code-runs\/([^/]+)\/(settle|pull-request|push-token|key|own-key|changes)$/);
  if (!match) {return null;}
  const runId = requireUuid(decodeURIComponent(match[1]), "id");
  if (match[2] === "settle") {return settleRun(ctx, runId);}
  if (match[2] === "key") {return issueKey(ctx, runId);}
  if (match[2] === "changes") {return changes(ctx, runId);}
  if (match[2] === "own-key") {return ownRunKey(ctx, runId);}
  return match[2] === "push-token" ? pushToken(ctx, runId) : openPullRequest(ctx, runId);
};
