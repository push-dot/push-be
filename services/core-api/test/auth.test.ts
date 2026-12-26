import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";
import { sha256Hex } from "../src/http.ts";
import { ctxFor, readJson } from "../test-support/recorder.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import type { Row } from "../test-support/recorder.ts";
import { clearDeletion } from "../src/routes/auth-session.ts";

const NOW = new Date("2026-10-21T00:00:00Z");

const githubFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("access_token")) {return Response.json({ access_token: "gho_x" });}
  const ua = new Headers(init?.headers).get("user-agent");
  return ua ? Response.json({ id: 42, login: "ada" }) : new Response("forbidden", { status: 403 });
};

const githubQuery: Deps["query"] = async (sql) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("FROM oauth_states")) {
    return {
      rows: [{
        state: "s1", provider: "github", code_challenge: "c", redirect_uri: "https://x/cb",
        final_uri: "push://auth/callback", expires_at: "2099-01-01T00:00:00Z",
      }],
      rowCount: 1,
    };
  }
  return { rows: [], rowCount: 1 };
};

test("github callback sends a User-Agent when fetching the user", async () => {
  resetLimits();
  const env = {
    APP_ENV: "production", MANAGED_AI: "1",
    GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "secret",
  } as CoreEnv;
  // Mirrors api.github.com: 403 without a User-Agent header.
  const res = await handle(
    new Request("https://core.example/api/v1/auth/github/callback?code=abc&state=s1"),
    env,
    { query: githubQuery, now: () => NOW, fetch: githubFetch },
  );
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location") ?? "", /^push:\/\/auth\/callback\?code=/);
  assert.equal(new URL(res.headers.get("location") ?? "").searchParams.get("state"), "s1");
});

function deletionDeps() {
  const sqls: Array<string> = [];
  const providerCalls: Array<string> = [];
  const query: Deps["query"] = async (sql) => {
    sqls.push(sql);
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("FROM users WHERE id")) {
      return { rows: [{ id: "u1", display_name: "a", locale: "ko", plan: "PRO", subscription_status: "ACTIVE", stripe_customer_id: "cus_1", period_ends_at: null, created_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const fetch = async (input: RequestInfo | URL) => {
    providerCalls.push(String(input));
    return Response.json({});
  };
  const env = { APP_ENV: "development", DEV_AUTH_TOKEN: "dev", DEV_USER_ID: "u1" } as CoreEnv;
  const call = () => handle(
    new Request("https://core.example/api/v1/me", { method: "DELETE", headers: { authorization: "Bearer dev" } }),
    env,
    { query, now: () => NOW, fetch },
  );
  return { sqls, providerCalls, call };
}

test("DELETE /me marks the account and revokes tokens without calling a payment provider", async () => {
  resetLimits();
  const d = deletionDeps();
  const res = await d.call();
  assert.equal(res.status, 204);
  assert.deepEqual(d.providerCalls, []);
  assert.ok(d.sqls.some((s) => s.includes("SET deletion_requested_at = $2")));
  assert.ok(d.sqls.some((s) => s.includes("UPDATE refresh_tokens SET revoked_at")));
});

const missingCompaniesQuery: Deps["query"] = async (sql) => {
  if (sql.includes("company_members") || sql.includes("UPDATE companies")) {
    throw Object.assign(new Error('relation "companies" does not exist'), { code: "42P01" });
  }
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("FROM users WHERE id")) {
    return { rows: [{ id: "u1", display_name: "a", locale: "ko", plan: "PRO", subscription_status: "ACTIVE", stripe_customer_id: "cus_1", period_ends_at: null, created_at: NOW.toISOString() }], rowCount: 1 };
  }
  return { rows: [], rowCount: 1 };
};

test("DELETE /me still deletes when the companies table is missing", async () => {
  resetLimits();
  const env = { APP_ENV: "development", DEV_AUTH_TOKEN: "dev", DEV_USER_ID: "u1" } as CoreEnv;
  const res = await handle(
    new Request("https://core.example/api/v1/me", { method: "DELETE", headers: { authorization: "Bearer dev" } }),
    env,
    { query: missingCompaniesQuery, now: () => NOW },
  );
  assert.equal(res.status, 204);
});

const clearDeletionQuery: Deps["query"] = async (sql) => {
  if (sql.includes("UPDATE companies")) {
    throw Object.assign(new Error('relation "companies" does not exist'), { code: "42P01" });
  }
  return { rows: [], rowCount: 1 };
};

test("clearDeletion ignores a missing companies table", async () => {
  await clearDeletion(ctxFor({ query: clearDeletionQuery }), "u1");
});

const preMigrationFetch = async (input: RequestInfo | URL) =>
  String(input).includes("access_token") ? Response.json({ access_token: "gho_x" }) : Response.json({ id: 42, login: "ada" });

const preMigrationQuery: Deps["query"] = async (sql) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("deletion_requested_at")) {throw Object.assign(new Error('column "deletion_requested_at" does not exist'), { code: "42703" });}
  if (sql.includes("FROM oauth_states")) {
    return {
      rows: [{
        state: "s1", provider: "github", code_challenge: "c", redirect_uri: "https://x/cb",
        final_uri: "push://auth/callback", expires_at: "2099-01-01T00:00:00Z",
      }],
      rowCount: 1,
    };
  }
  return { rows: [], rowCount: 1 };
};

test("login still works before migration 0018 is applied", async () => {
  resetLimits();
  const env = {
    APP_ENV: "production", MANAGED_AI: "1",
    GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "secret",
  } as CoreEnv;
  const res = await handle(
    new Request("https://core.example/api/v1/auth/github/callback?code=abc&state=s1"),
    env,
    { query: preMigrationQuery, now: () => NOW, fetch: preMigrationFetch },
  );
  assert.equal(res.status, 302);
});

test("logout deletes the caller's push token, or all Push-app rows when no token is sent", async () => {
  const seen: Array<{ sql: string; params: Array<unknown> }> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    return { rows: [], rowCount: 1 };
  };
  const logout = (body: Row) => handle(
    new Request("https://core.example/api/v1/auth/logout", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }),
    { APP_ENV: "production" },
    { query, now: () => NOW },
  );
  resetLimits();
  assert.equal((await logout({ refreshToken: "r1", pushToken: "ExponentPushToken[a]" })).status, 204);
  assert.equal((await logout({ refreshToken: "r1" })).status, 204);
  const calls = seen.filter((c) => c.sql.includes("DELETE FROM user_devices"));
  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /user_id IN \(SELECT user_id FROM target\) AND \(\$3::text IS NULL AND \$4::text = 'push' OR token = \$3::text\) AND app = \$4::text\)/);
  assert.equal(calls[0].params[2], "ExponentPushToken[a]");
  assert.equal(calls[1].params[2], null);
  assert.equal(calls[1].params[3], "push");
  assert.equal((await logout({ refreshToken: "r1", pushToken: "ExponentPushToken[b]", app: "push-bot" })).status, 204);
  assert.equal(seen.filter((c) => c.sql.includes("DELETE FROM user_devices")).at(-1)?.params[3], "push-bot");
  assert.equal((await logout({ refreshToken: "r1", app: "ipad" })).status, 400);
});

const reauthDeps = (loginAt: string | null | "none") => {
  const sqls: Array<string> = [];
  const stripeCalls: Array<string> = [];
  const query: Deps["query"] = async (sql) => {
    sqls.push(sql);
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("FROM access_tokens t JOIN users u")) {
      return { rows: [{ id: "u1", display_name: "a", locale: "ko", plan: "FREE", subscription_status: "NONE", stripe_customer_id: null, period_ends_at: null, created_at: NOW.toISOString(), token_expires_at: "2099-01-01T00:00:00Z" }], rowCount: 1 };
    }
    if (sql.includes("r.login_at")) {return loginAt === "none" ? { rows: [], rowCount: 0 } : { rows: [{ login_at: loginAt }], rowCount: 1 };}
    return { rows: [], rowCount: 1 };
  };
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    stripeCalls.push(`${init?.method} ${String(input)}`);
    return Response.json({ data: [] });
  };
  const call = () => handle(
    new Request("https://core.example/api/v1/me", { method: "DELETE", headers: { authorization: "Bearer session-token" } }),
    { APP_ENV: "production", MANAGED_AI: "1" },
    { query, now: () => NOW, fetch },
  );
  return { sqls, stripeCalls, call };
};

test("DELETE /me within 10 minutes of sign-in is allowed", async () => {
  resetLimits();
  const d = reauthDeps(new Date(NOW.getTime() - 9 * 60 * 1000).toISOString());
  assert.equal((await d.call()).status, 204);
});

for (const [name, loginAt] of [["older than 10 minutes", new Date(NOW.getTime() - 11 * 60 * 1000).toISOString()], ["unknown", null], ["missing", "none"]] as const) {
  test(`DELETE /me is REAUTH_REQUIRED when the sign-in time is ${name}`, async () => {
    resetLimits();
    const d = reauthDeps(loginAt);
    const res = await d.call();
    assert.equal(res.status, 403);
    assert.equal((await readJson<{ error: { code: string } }>(res)).error.code, "REAUTH_REQUIRED");
    assert.deepEqual(d.stripeCalls, []);
    assert.equal(d.sqls.some((s) => s.includes("deletion_requested_at")), false);
  });
}

test("refresh keeps the original sign-in time", async () => {
  resetLimits();
  const loginAt = "2026-10-20T23:55:00.000Z";
  let inserted: Array<unknown> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("FROM refresh_tokens WHERE token_hash")) {
      return { rows: [{ id: "r1", user_id: "u1", expires_at: "2099-01-01T00:00:00Z", revoked_at: null, login_at: new Date(loginAt) }], rowCount: 1 };
    }
    if (sql.includes("WITH revoked AS (UPDATE refresh_tokens")) {return { rows: [{ id: "r1" }], rowCount: 1 };}
    if (sql.includes("INSERT INTO refresh_tokens")) {inserted = params;}
    if (sql.includes("FROM users WHERE id")) {
      return { rows: [{ id: "u1", display_name: "a", locale: "ko", created_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const res = await handle(
    new Request("https://core.example/api/v1/auth/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: "t" }) }),
    { APP_ENV: "production", MANAGED_AI: "1" },
    { query, now: () => NOW },
  );
  assert.equal(res.status, 200);
  assert.equal(inserted[8], loginAt);
});

// Sign-in on a migrated Postgres (BILLING_PG_URL): every statement is real except the rate limit.
const PG_URL = process.env.BILLING_PG_URL;
const PG_SKIP = PG_URL ? false : "set BILLING_PG_URL to a migrated Postgres";
const RUN = crypto.randomUUID().slice(0, 8);
const DOMAIN = `work-${RUN}.example`;
const VERIFIER = "v".repeat(43);
const CHALLENGE = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))).toString("base64url");
const OAUTH: CoreEnv = {
  APP_ENV: "production", GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "[REDACTED-SECRET-oauth]",
  GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "[REDACTED-SECRET-oauth]",
};

let db: BotsPg | undefined;
before(async () => { if (PG_URL) {db = await botsPg(PG_URL);} });
after(async () => {
  await db?.pg.query("DELETE FROM users WHERE provider_subject LIKE $1", [`%${RUN}`]);
  await db?.close();
});

type Identity = { sub: string; email?: string; verified?: boolean; hd?: string; name?: string };

const provider = (who: Identity, broken: "" | "token" | "identity" | "mails" = ""): typeof fetch => async (input) => {
  const url = String(input);
  if (url.includes("token")) {return broken === "token" ? Response.json({ error: "bad" }, { status: 400 }) : Response.json({ access_token: "at" });}
  if (url.endsWith("/user/emails")) {
    if (broken === "mails") {throw new Error("down");}
    return Response.json([{ email: who.email, primary: true, verified: true }]);
  }
  return Response.json({ sub: who.sub, id: who.sub, name: who.name ?? "Ada", email: who.email, email_verified: who.verified ?? true, hd: who.hd }, { status: broken === "identity" ? 401 : 200 });
};

const send = (path: string, init: RequestInit = {}, extra: Partial<Deps> = {}, env: CoreEnv = OAUTH): Promise<Response> => {
  resetLimits();
  return handle(new Request("https://core.example/api/v1" + path, init), env, {
    query: async (sql, params) => (sql.includes("rate_limits") ? { rows: [{ hits: 1 }], rowCount: 1 } : db!.pg.query(sql, params)),
    transaction: db!.pg.transaction,
    now: () => new Date(),
    ...extra,
  });
};

const start = (name: string, query: Record<string, string> = {}, env: CoreEnv = OAUTH): Promise<Response> =>
  send(`/auth/${name}/start?${new URLSearchParams({ codeChallenge: CHALLENGE, codeChallengeMethod: "S256", redirectUri: "push://auth/callback", ...query })}`, {}, {}, env);

const startState = async (name: string, accountType = "PERSONAL"): Promise<string> =>
  (await readJson<{ data: { state: string } }>(await start(name, { accountType }))).data.state;

const callback = (name: string, state: string, fetchImpl: typeof fetch, at = new Date()): Promise<Response> =>
  send(`/auth/${name}/callback?code=c&state=${state}`, {}, { fetch: fetchImpl, now: () => at });

const codeFrom = (res: Response): string => new URL(res.headers.get("location") ?? "").searchParams.get("code") ?? "";

const codeFor = async (name: string, who: Identity, accountType = "PERSONAL"): Promise<string> =>
  codeFrom(await callback(name, await startState(name, accountType), provider(who)));

type Session = { status: number; userId: string; displayName: string; accountType: string; code: string; detail: string; accessToken: string };

const exchange = async (code: string, codeVerifier = VERIFIER, query?: Deps["query"]): Promise<Session> => {
  const res = await send("/auth/exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, codeVerifier }) }, query ? { query } : {});
  const body = await readJson<{ data?: { accessToken: string; user: { id: string; displayName: string; accountType: string } }; error?: { code: string; details: { accountType?: string } } }>(res);
  return {
    status: res.status, userId: body.data?.user.id ?? "", displayName: body.data?.user.displayName ?? "", accountType: body.data?.user.accountType ?? "",
    code: body.error?.code ?? "", detail: body.error?.details?.accountType ?? "", accessToken: body.data?.accessToken ?? "",
  };
};

const signIn = async (name: string, who: Identity, accountType = "PERSONAL"): Promise<Session> =>
  exchange(await codeFor(name, who, accountType));

const accounts = async (email: string): Promise<Array<Row>> =>
  (await db!.pg.query("SELECT id, is_employer FROM users WHERE lower(email) = $1", [email])).rows;

const tokensOf = async (sub: string): Promise<number> => Number((await db!.pg.query(
  "SELECT count(*)::int AS n FROM refresh_tokens t JOIN users u ON u.id = t.user_id WHERE u.provider_subject = $1", [sub])).rows[0]?.n);

test("a second sign-in of the same person gives the same account, personal and employer", { skip: PG_SKIP }, async () => {
  for (const [accountType, who] of [
    ["PERSONAL", { sub: `p-${RUN}`, email: `p-${RUN}@mail.example` }],
    ["EMPLOYER", { sub: `e-${RUN}`, email: `e@${DOMAIN}`, hd: DOMAIN }],
  ] as const) {
    const first = await signIn("google", who, accountType);
    const again = await signIn("google", who, accountType);
    assert.equal(first.status, 200);
    assert.equal(first.accountType, accountType);
    assert.equal(again.userId, first.userId);
    assert.equal((await accounts(who.email)).length, 1);
  }
});

test("an employer keeps the account after the provider's mail changes, by its linked identity or its first sign-in", { skip: PG_SKIP }, async () => {
  const sub = `moved-${RUN}`;
  const first = await signIn("google", { sub, email: `old@${DOMAIN}`, hd: DOMAIN }, "EMPLOYER");
  assert.equal((await signIn("google", { sub, email: `new@${DOMAIN}`, hd: DOMAIN }, "EMPLOYER")).userId, first.userId);

  const linked = crypto.randomUUID();
  await db!.pg.query("INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email) VALUES ($1, 'email', $2, 'HR', true, $3)", [linked, `linked-mail-${RUN}`, `linked@${DOMAIN}`]);
  await db!.pg.query("INSERT INTO user_identities (provider, provider_subject, user_id) VALUES ('google', $1, $2)", [`linked-${RUN}`, linked]);
  assert.equal((await signIn("google", { sub: `linked-${RUN}`, email: `elsewhere@${DOMAIN}`, hd: DOMAIN }, "EMPLOYER")).userId, linked);
});

test("an employer account made with this mail during the sign-in is joined, not doubled", { skip: PG_SKIP }, async () => {
  const email = `late@${DOMAIN}`;
  const code = await codeFor("google", { sub: `late-${RUN}`, email, hd: DOMAIN }, "EMPLOYER");
  const id = crypto.randomUUID();
  await db!.pg.query("INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email) VALUES ($1, 'email', $2, 'HR', true, $3)", [id, `late-mail-${RUN}`, email]);
  let missed = false;
  const session = await exchange(code, VERIFIER, async (sql, params) => {
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    // The first look for the mail ran before the other account was saved.
    if (!missed && sql.includes("lower(email) = lower($1)")) {
      missed = true;
      return { rows: [], rowCount: 0 };
    }
    return db!.pg.query(sql, params);
  });
  assert.equal(session.status, 200);
  assert.equal(session.userId, id);
  assert.equal((await accounts(email)).length, 1);
});

test("a personal sign-in from another provider with the same mail makes its own account without the mail", { skip: PG_SKIP }, async () => {
  const email = `same-${RUN}@mail.example`;
  const google = await signIn("google", { sub: `g-${RUN}`, email });
  const github = await signIn("github", { sub: `h-${RUN}`, email });
  assert.equal(github.status, 200);
  assert.notEqual(github.userId, google.userId);
  assert.deepEqual((await accounts(email)).map((row) => row.id), [google.userId]);
});

test("an employer sign-in never returns a personal account, by mail or by identity", { skip: PG_SKIP }, async () => {
  const email = `boss@${DOMAIN}`;
  const personal = await signIn("google", { sub: `own-${RUN}`, email });
  for (const sub of [`own-${RUN}`, `other-${RUN}`]) {
    const refused = await signIn("google", { sub, email, hd: DOMAIN }, "EMPLOYER");
    assert.equal(refused.status, 409, sub);
    assert.equal(refused.code, "EMAIL_TAKEN");
    assert.equal(refused.detail, "PERSONAL");
    assert.equal(refused.accessToken, "");
  }
  assert.deepEqual(await accounts(email), [{ id: personal.userId, is_employer: false }]);
});

test("an employer sign-in joins the employer account that has its mail, and a personal sign-in does not", { skip: PG_SKIP }, async () => {
  const email = `hr@${DOMAIN}`;
  const id = crypto.randomUUID();
  await db!.pg.query("INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email) VALUES ($1, 'email', $2, 'HR', true, $3)", [id, `mail-${RUN}`, email]);
  assert.equal((await signIn("google", { sub: `hr-${RUN}`, email, hd: DOMAIN }, "EMPLOYER")).userId, id);
  const personal = await signIn("google", { sub: `hr2-${RUN}`, email });
  assert.equal(personal.status, 200);
  assert.notEqual(personal.userId, id);
});

test("an employer sign-in with an unverified mail gets no session and no account", { skip: PG_SKIP }, async () => {
  const email = `unverified@${DOMAIN}`;
  const refused = await signIn("google", { sub: `u-${RUN}`, email, verified: false, hd: DOMAIN }, "EMPLOYER");
  assert.equal(refused.code, "EMAIL_NOT_VERIFIED");
  assert.deepEqual(await accounts(email), []);
});

test("an expired or used sign-in code, or a wrong verifier, gives no token", { skip: PG_SKIP }, async () => {
  const who = { sub: `code-${RUN}`, email: `code-${RUN}@mail.example` };
  assert.equal((await signIn("google", who)).status, 200);
  const issued = await tokensOf(who.sub);

  const used = await codeFor("google", who);
  assert.equal((await exchange(used)).status, 200);
  const expired = await codeFor("google", who);
  await db!.pg.query("UPDATE exchange_codes SET expires_at = now() - interval '1 second' WHERE code = $1", [expired]);
  const guessed = await codeFor("google", who);
  for (const [name, refused] of [["used", await exchange(used)], ["expired", await exchange(expired)], ["verifier", await exchange(guessed, "w".repeat(43))]] as const) {
    assert.equal(refused.status, 401, name);
    assert.equal(refused.code, "UNAUTHENTICATED", name);
    assert.equal(refused.accessToken, "", name);
  }
  assert.equal(await tokensOf(who.sub), issued + 1, "only the first use of a code issued a token");
});

test("two exchanges of one code at the same moment give one session", { skip: PG_SKIP }, async () => {
  const who = { sub: `race-${RUN}`, email: `race-${RUN}@mail.example` };
  assert.equal((await signIn("google", who)).status, 200);
  const code = await codeFor("google", who);
  const both = await Promise.all([exchange(code), exchange(code)]);
  assert.deepEqual(both.map((res) => res.status).sort((a, b) => a - b), [200, 401]);
  assert.equal(await tokensOf(who.sub), 2);
});

const refusal = async (res: Response): Promise<string> => {
  assert.equal(res.headers.get("location"), null);
  return (await readJson<{ error: { code: string } }>(res)).error.code;
};

const codes = async (): Promise<number> => Number((await db!.pg.query(
  "SELECT count(*)::int AS n FROM exchange_codes WHERE provider_subject = $1", [`state-${RUN}`])).rows[0]?.n);

test("an expired, used or other provider's state gives no sign-in code", { skip: PG_SKIP }, async () => {
  const who = { sub: `state-${RUN}`, email: `state-${RUN}@mail.example` };
  const used = await startState("google");
  assert.equal((await callback("google", used, provider(who))).status, 302);
  const later = new Date(Date.now() + 86_400_000);
  for (const [name, res] of [
    ["used", await callback("google", used, provider(who))],
    ["expired", await callback("google", await startState("google"), provider(who), later)],
    ["provider", await callback("github", await startState("google"), provider(who))],
  ] as const) {
    assert.equal(res.status, 401, name);
    assert.equal(await refusal(res), "UNAUTHENTICATED", name);
  }
  assert.equal(await codes(), 1);
});

const WEB: CoreEnv = { ...OAUTH, OAUTH_REDIRECT_ORIGINS: "https://web.example" };

const unused: typeof fetch = async () => {throw new Error("no provider call expected");};

test("a sign-in that is cancelled or fails goes back to the client, once, with no sign-in code", { skip: PG_SKIP }, async () => {
  const who = { sub: `state-${RUN}`, email: `state-${RUN}@mail.example` };
  const before = await codes();
  const ends = [
    ["error=access_denied", unused, "SIGN_IN_CANCELLED"],
    ["error=server_error&code=c", unused, "PROVIDER_ERROR"],
    ["", unused, "PROVIDER_ERROR"],
    ["code=c", provider(who, "token"), "PROVIDER_ERROR"],
    ["code=c", provider(who, "identity"), "PROVIDER_ERROR"],
  ] as const;
  for (const name of ["google", "github"]) {
    for (const redirectUri of ["push://auth/callback", "https://web.example/auth/callback"]) {
      for (const [sent, fetchImpl, error] of ends) {
        const at = `${name} ${redirectUri} ${sent}`;
        const { state } = (await readJson<{ data: { state: string } }>(await start(name, { redirectUri }, WEB))).data;
        const path = `/auth/${name}/callback?${sent}&state=${state}`;
        const res = await send(path, {}, { fetch: fetchImpl });
        assert.equal(res.status, 302, at);
        assert.equal(res.headers.get("location"), `${redirectUri}?error=${error}&state=${state}`, at);
        const again = await send(path, {}, { fetch: fetchImpl });
        assert.equal(again.status, 401, at);
        assert.equal(await refusal(again), "UNAUTHENTICATED", at);
      }
    }
  }
  const unknown = await send("/auth/google/callback?error=access_denied&state=unknown");
  assert.equal(unknown.status, 401);
  assert.equal(await refusal(unknown), "UNAUTHENTICATED");
  assert.equal(await codes(), before);
});

test("a GitHub mail that cannot be read is not trusted", { skip: PG_SKIP }, async () => {
  const who = { sub: `gh-${RUN}`, email: `gh-${RUN}@mail.example` };
  const res = await callback("github", await startState("github"), provider(who, "mails"));
  assert.equal(res.status, 302);
  const refused = await exchange(codeFrom(res));
  assert.equal(refused.status, 400);
  assert.equal(refused.code, "EMAIL_NOT_VERIFIED");
  assert.deepEqual(await accounts(who.email), []);
});

test("an expired access token is a 401", { skip: PG_SKIP }, async () => {
  const session = await signIn("google", { sub: `old-${RUN}`, email: `old-${RUN}@mail.example` });
  const me = () => send("/me/code-limits", { headers: { authorization: `Bearer ${session.accessToken}` } });
  assert.notEqual((await me()).status, 401);
  await db!.pg.query("UPDATE access_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [await sha256Hex(session.accessToken)]);
  const res = await me();
  assert.equal(res.status, 401);
  assert.equal(await refusal(res), "TOKEN_EXPIRED");
});

test("sign-in starts only for an allowed redirect and account type", { skip: PG_SKIP }, async () => {
  const env: CoreEnv = { ...OAUTH, OAUTH_REDIRECT_ORIGINS: "not an origin,https://app.example" };
  assert.equal((await start("google", { redirectUri: "https://app.example/auth/callback" }, env)).status, 200);
  for (const [field, query] of [
    ["redirectUri", { redirectUri: "https://evil.example/auth/callback" }],
    ["accountType", { accountType: "ADMIN" }],
  ] as const) {
    const res = await start("google", query, env);
    assert.equal(res.status, 400, field);
    const body = await readJson<{ error: { code: string; details: { field: string } } }>(res);
    assert.equal(body.error.code, "VALIDATION_ERROR");
    assert.equal(body.error.details.field, field);
  }
});

test("an unreadable delete body still deletes the account and sends nothing to Apple", { skip: PG_SKIP }, async () => {
  const session = await signIn("google", { sub: `del-${RUN}`, email: `del-${RUN}@mail.example` });
  const calls: Array<string> = [];
  const res = await send("/me", { method: "DELETE", headers: { authorization: `Bearer ${session.accessToken}` }, body: "{broken" },
    { fetch: async (input) => { calls.push(String(input)); return Response.json({}); } });
  assert.equal(res.status, 204);
  assert.equal(calls.some((url) => url.includes("apple")), false);
  const row = (await db!.pg.query("SELECT deletion_requested_at IS NOT NULL AS gone FROM users WHERE id = $1", [session.userId])).rows[0];
  assert.equal(row?.gone, true);
});

const rowName = async (userId: string): Promise<string> =>
  String((await db!.pg.query("SELECT display_name FROM users WHERE id = $1", [userId])).rows[0]?.display_name);

test("a first sign-in with Google or GitHub answers with the person's name, cut to 20 characters", { skip: PG_SKIP }, async () => {
  const long = "Ada Augusta King Countess of Lovelace";
  for (const [provider_, name, shown] of [["google", "Ada", "Ada"], ["github", "Ada", "Ada"], ["google", long, long.slice(0, 20)]] as const) {
    const sub = `n-${provider_}-${name.length}-${RUN}`;
    const session = await signIn(provider_, { sub, email: `${sub}@mail.example`, name });
    assert.deepEqual([session.status, session.displayName, await rowName(session.userId)], [200, shown, shown]);
  }
});

test("a first sign-in whose mail belongs to another account still answers with the name", { skip: PG_SKIP }, async () => {
  const email = `taken-${RUN}@mail.example`;
  await db!.pg.query("INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email) VALUES ($1, 'email', $2, 'HR', true, $3)", [crypto.randomUUID(), `taken-${RUN}`, email]);
  const session = await signIn("google", { sub: `second-${RUN}`, email, name: "Ada" });
  assert.deepEqual([session.status, session.displayName, await rowName(session.userId)], [200, "Ada", "Ada"]);
});
