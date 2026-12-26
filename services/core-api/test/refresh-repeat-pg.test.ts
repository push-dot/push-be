// A refresh sent again after a lost answer. Real routes and statements on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { Deps } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import { queryToleratingCompany, AUTH_SQL, AUTH_RATE_SQL } from "../../gateway/src/middleware/ratelimit-sql.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { whileHeld } from "../test-support/held.ts";
import { everyOrder } from "../test-support/orders.ts";
import type { Side } from "../test-support/orders.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const sql = async (text: string, params: Array<unknown> = []) => (await db!.pg.query(text, params)).rows;

const realQuery: Query = async (text, params) => (text.includes("rate_limits") ? { rows: [{ hits: 1 }], rowCount: 1 } : db!.pg.query(text, params));

type Call = { body?: unknown; access?: string; on?: Side; query?: Query; transaction?: Deps["transaction"] };
type Answer = { error?: { code: string }; data?: { accessToken: string; refreshToken: string; user: { companyId: string | null } } };
const call = async (method: string, path: string, { body, access, on, query, transaction = db!.pg.transaction }: Call = {}) => {
  const headers = new Headers({ "content-type": "application/json", "idempotency-key": randomUUID() });
  if (access) {headers.set("authorization", `Bearer ${access}`);}
  const own = query ?? realQuery;
  const res = await handle(new Request("https://core.example/api/v1" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    { APP_ENV: "production" }, { transaction, now: () => new Date(), ...on?.deps, query: on ? on.wrap(own) : own });
  const text = await res.text();
  const json: Answer = text ? JSON.parse(text) : {};
  return { status: res.status, code: json.error?.code, data: json.data };
};

const refresh = (refreshToken: string, on?: Side) => call("POST", "/auth/refresh", { body: { refreshToken }, on });
const logout = (refreshToken: string, on?: Side) => call("POST", "/auth/logout", { body: { refreshToken }, on });
const me = (access: string, on?: Side) => call("GET", "/jobs", { access, on });

/** A session as of before this column set: the token has no `replaces`. */
const signIn = async (user: Person): Promise<string> => {
  const token = randomUUID();
  await sql("INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, created_at, login_at) VALUES ($1, $2, $3, now() + interval '30 days', now(), now())",
    [randomUUID(), user.id, await sha256Hex(token)]);
  return token;
};

type Pair = { accessToken: string; refreshToken: string };
const isPair = (value: unknown): value is Pair => typeof value === "object" && value !== null && "accessToken" in value && "refreshToken" in value;
const pairOf = async (token: string): Promise<Pair> => {
  const res = await refresh(token);
  assert.equal(res.status, 200, res.code);
  assert.ok(isPair(res.data));
  return res.data;
};

/** A signed-in person whose refresh of `sent` was answered with `first`. */
const rotated = async (user?: Person) => {
  const person = user ?? await db!.person("FREE");
  const sent = await signIn(person);
  return { user: person, sent, first: await pairOf(sent) };
};

const living = async (user: Person): Promise<number> =>
  Number((await sql("SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL", [user.id]))[0].n);

const alive = async (refreshToken: string): Promise<boolean> =>
  (await sql("SELECT 1 FROM refresh_tokens WHERE token_hash = $1 AND revoked_at IS NULL", [await sha256Hex(refreshToken)])).length === 1;

const endsAll = async (user: Person, token: string): Promise<void> => {
  const res = await refresh(token);
  assert.deepEqual([res.status, res.code], [401, "SESSION_REPLACED"]);
  assert.equal(await living(user), 0);
};

test("a token sent again gets a fresh pair three times, and the fourth ends all", skip, async () => {
  const { user, sent, first } = await rotated();
  let last = first;
  for (let number = 1; number <= 3; number++) {
    const next = await pairOf(sent);
    assert.equal(await alive(last.refreshToken), false);
    assert.equal((await me(last.accessToken)).status, 401);
    assert.equal(await living(user), 1);
    last = next;
  }
  const [row] = await sql("SELECT repeats::int AS repeats FROM refresh_tokens WHERE token_hash = $1", [await sha256Hex(sent)]);
  assert.equal(row.repeats, 3);
  // The last pair stays unused here, so only the count refuses the fourth.
  await endsAll(user, sent);
});

const gatewayQuery = async (text: string, params: Array<unknown>) => (await db!.pg.query(text, params)).rows;

const uses = {
  "the access token in core": async (pair) => { assert.equal((await me(pair.accessToken)).status, 200); },
  "the access token in the gateway": async (pair) => {
    await queryToleratingCompany(gatewayQuery, AUTH_SQL, [await sha256Hex(pair.accessToken)]);
  },
  "the access token in the gateway with its rate lease": async (pair) => {
    const minute = Math.floor(Date.now() / 60_000);
    await queryToleratingCompany(gatewayQuery, AUTH_RATE_SQL,
      [await sha256Hex(pair.accessToken), minute, minute * 60 + 120, 100, Date.now() / 1000, 1, 0]);
  },
  // The AI service writes the same column: services/ai/tests/test_first_use_auth_pg.py.
  "the access token in the AI service": async (pair) => {
    await sql("UPDATE access_tokens SET first_used_at = now() WHERE token_hash = $1", [await sha256Hex(pair.accessToken)]);
  },
  "the refresh token": async (pair) => { await pairOf(pair.refreshToken); },
} satisfies Record<string, (pair: Pair) => Promise<void>>;

for (const [what, use] of Object.entries(uses)) {
  test(`after a use of ${what}, the repeat ends all`, skip, async () => {
    const { user, sent, first } = await rotated();
    await use(first);
    await endsAll(user, sent);
  });
}

test("an older token, one past 24 hours and one without a replacement end all", skip, async () => {
  const older = await rotated();
  await pairOf(older.first.refreshToken);
  await endsAll(older.user, older.sent);

  const late = await rotated();
  await sql("UPDATE refresh_tokens SET revoked_at = now() - interval '24 hours 1 second' WHERE token_hash = $1", [await sha256Hex(late.sent)]);
  await endsAll(late.user, late.sent);

  const old = await rotated();
  await sql("UPDATE refresh_tokens SET replaces = NULL WHERE user_id = $1", [old.user.id]);
  await endsAll(old.user, old.sent);

  const repeated = await rotated();
  const fresh = await pairOf(repeated.sent);
  assert.equal((await me(fresh.accessToken)).status, 200);
  await endsAll(repeated.user, repeated.first.refreshToken);
});

test("an access token used five times writes its first use once", skip, async () => {
  const { first } = await rotated();
  let writes = 0;
  const counting: Query = async (text, params) => {
    if (text.startsWith("UPDATE access_tokens SET first_used_at")) {writes++;}
    return realQuery(text, params);
  };
  for (let n = 0; n < 5; n++) {assert.equal((await call("GET", "/jobs", { access: first.accessToken, query: counting })).status, 200);}
  assert.equal(writes, 1);
});

test("a sign-out with the present pair leaves a repeat nothing", skip, async () => {
  const { user, sent, first } = await rotated();
  assert.equal((await logout(first.refreshToken)).status, 204);
  await endsAll(user, sent);
});

test("a sign-out with a repeated token ends the pair that replaced the same one", skip, async () => {
  const { user, sent, first } = await rotated();
  await pairOf(sent);
  assert.equal(await living(user), 1);
  assert.equal((await logout(first.refreshToken)).status, 204);
  assert.equal(await living(user), 0);
  await endsAll(user, sent);
});

test("a sign-out with the rotated token ends the pair that replaced it, and no further", skip, async () => {
  const one = await rotated();
  assert.equal((await logout(one.sent)).status, 204);
  assert.equal(await living(one.user), 0);
  await endsAll(one.user, one.sent);

  const two = await rotated();
  const third = await pairOf(two.first.refreshToken);
  assert.equal((await logout(two.sent)).status, 204);
  assert.equal(await alive(third.refreshToken), true);
});

const resetPassword = async (user: Person, on?: Side) => {
  const token = randomUUID();
  await sql("INSERT INTO email_tokens (id, kind, user_id, token_hash, expires_at) VALUES ($1, 'RESET', $2, $3, now() + interval '1 hour')",
    [randomUUID(), user.id, await sha256Hex(token)]);
  return call("POST", "/auth/email/password-reset/confirm", { body: { token, password: "a-new-Passw0rd!" }, on });
};

test("after a password reset or an account deletion a repeat gives no session", skip, async () => {
  const reset = await rotated();
  assert.equal((await resetPassword(reset.user)).status, 204);
  await endsAll(reset.user, reset.sent);

  const gone = await rotated();
  const other = await pairOf(await signIn(gone.user));
  assert.equal((await call("DELETE", "/me", { access: other.accessToken })).status, 204);
  await endsAll(gone.user, gone.sent);
});

test("after a removal from a company the fresh pair has no way into it", skip, async () => {
  const boss = await db!.employer("반복회사", `${randomUUID()}@boss.example`);
  const member = await db!.person("FREE");
  await sql("UPDATE users SET is_employer = true WHERE id = $1", [member.id]);
  await sql("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [boss.companyId, member.id]);
  await sql("INSERT INTO user_consents (user_id, reference_data, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1, false, '1.4', now(), now(), now())", [boss.id]);
  const { sent } = await rotated(member);
  const admin = await pairOf(await signIn(boss));
  assert.equal((await call("DELETE", `/companies/me/members/${member.id}`, { access: admin.accessToken })).status, 204);
  const res = await refresh(sent);
  assert.equal(res.status, 200);
  assert.equal(res.data!.user.companyId, null);
  assert.equal((await call("GET", "/companies/me/members", { access: res.data!.accessToken })).status, 404);
});

/** `run` with each side held before each of its statements. */
const orders = async <H, F>(held: (made: Awaited<ReturnType<typeof rotated>>, on: Side) => Promise<H>,
  free: (made: Awaited<ReturnType<typeof rotated>>, on: Side) => Promise<F>) => {
  const all = await everyOrder(db!.pg, () => rotated(), held, free);
  for (const order of all) {assert.deepEqual(order.errors, [], order.statement);}
  return all;
};

const again = (made: { sent: string }, on: Side) => refresh(made.sent, on);

test("two repeats at the same moment leave one living pair", skip, async () => {
  for (const order of await orders(again, again)) {
    assert.deepEqual([order.held.status, order.free.status], [200, 200], order.statement);
    const pairs = [order.held.data!.refreshToken, order.free.data!.refreshToken];
    assert.equal((await Promise.all(pairs.map(alive))).filter(Boolean).length, 1, order.statement);
    assert.equal(await living(order.made.user), 1, order.statement);
  }
});

test("two requests with the same living token: both answered, the first answer's pair ended", skip, async () => {
  const all = await everyOrder(db!.pg, async () => { const user = await db!.person("FREE"); return { user, sent: await signIn(user) }; }, again, again);
  for (const order of all) {
    assert.deepEqual([order.held.status, order.free.status], [200, 200], order.statement);
    assert.equal(await living(order.made.user), 1, order.statement);
    // The one that waited, or came later, holds the living pair. A client that stored the other one signs in again.
    const [lost] = (await alive(order.held.data!.refreshToken)) ? [order.free] : [order.held];
    await endsAll(order.made.user, lost.data!.refreshToken);
  }
});

const checkUse = async (useStatus: number, repeatStatus: number, user: Person, line: string) => {
  assert.ok((useStatus === 200) !== (repeatStatus === 200), `${line}: use ${useStatus}, repeat ${repeatStatus}`);
  if (repeatStatus !== 200) {assert.equal(await living(user), 0, line);}
};

const use = (made: { first: Pair }, on: Side) => me(made.first.accessToken, on);
const reset = (made: { user: Person }, on: Side) => resetPassword(made.user, on);

test("a repeat beside the first use of the new access token: never both", skip, async () => {
  for (const order of await orders(use, again)) {await checkUse(order.held.status, order.free.status, order.made.user, order.statement);}
  for (const order of await orders(again, use)) {await checkUse(order.free.status, order.held.status, order.made.user, order.statement);}
});

test("a repeat beside a password reset leaves nothing alive", skip, async () => {
  for (const order of [...await orders(reset, again), ...await orders(again, reset)]) {
    assert.equal(await living(order.made.user), 0, order.statement);
  }
});

const outWith = {
  "the replaced pair": (made: { first: Pair }, on: Side) => logout(made.first.refreshToken, on),
  "the sent token": (made: { sent: string }, on: Side) => logout(made.sent, on),
};

for (const [which, out] of Object.entries(outWith)) {
  test(`a repeat beside a sign-out with ${which} leaves nothing alive`, skip, async () => {
    for (const order of [...await orders(out, again), ...await orders(again, out)]) {
      assert.equal(await living(order.made.user), 0, order.statement);
    }
  });
}

/** A refresh whose statements and transactions all run on `q`, so nothing it wrote is committed before the holder. */
const refreshOn = (q: Query, refreshToken: string) => call("POST", "/auth/refresh", {
  body: { refreshToken },
  query: async (text, params) => (text.includes("rate_limits") ? { rows: [{ hits: 1 }], rowCount: 1 } : q(text, params)),
  transaction: (work) => work(q),
});

const nothingLives = async (user: Person): Promise<void> => {
  assert.equal(await living(user), 0, "refresh tokens");
  const [row] = await sql("SELECT count(*)::int AS n FROM access_tokens WHERE user_id = $1 AND expires_at > now()", [user.id]);
  assert.equal(row.n, 0, "access tokens");
};

/** `older` was rotated twice over: sending it ends all. `sent` may still be repeated. */
const twice = async () => {
  const { user, sent: older, first } = await rotated();
  await pairOf(first.refreshToken);
  return { user, older, sent: first.refreshToken };
};

for (const [first, held, waiting] of [["a repeat", "sent", "older"], ["the ending", "older", "sent"]] as const) {
  test(`an older used token beside a repeat, ${first} first: nothing stays alive`, skip, async () => {
    const made = await twice();
    await whileHeld(db!.pg, async (q) => {
      await refreshOn(q, made[held]);
      return { rows: [], rowCount: 0 };
    }, [() => refresh(made[waiting])]);
    await nothingLives(made.user);
  });
}

test("the sessions are ended also when the users row stays locked", skip, async () => {
  const made = await twice();
  await db!.pg.transaction!(async (q) => {
    await q("SELECT id FROM users WHERE id = $1 FOR SHARE", [made.user.id]);
    const res = await refresh(made.older);
    assert.deepEqual([res.status, res.code], [401, "SESSION_REPLACED"]);
    await nothingLives(made.user);
  });
});
