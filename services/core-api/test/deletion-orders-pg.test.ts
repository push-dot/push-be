// DELETE /me beside a request of the same account that was already signed in. Every order, on a migrated Postgres
// (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { everyOrder } from "../test-support/orders.ts";
import type { Side } from "../test-support/orders.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Made = { user: Person; room: string; posting: string };
const prepare = async (): Promise<Made> => {
  const user = await db!.person("FREE");
  const room = randomUUID();
  await db!.pg.query("INSERT INTO conversations (id, user_id) VALUES ($1, $2)", [room, user.id]);
  return { user, room, posting: await db!.posting("탈퇴회사") };
};

const said = (res: { status: number; error?: { code: string } }): string => [res.status, res.error?.code].filter(Boolean).join(" ");
// The faked sign-in ends with the account's tokens, as the real one does.
const signedIn = (user: Person): Query => {
  const faked = db!.queryAs(user);
  return async (sql, params) => {
    if (sql.includes("FROM access_tokens t JOIN users")
      && (await db!.pg.query("SELECT 1 FROM users WHERE id = $1 AND deletion_requested_at IS NOT NULL", [user.id])).rows.length > 0) {return { rows: [], rowCount: 0 };}
    return faked(sql, params);
  };
};
const as = (made: Made, on?: Side) => ({ ...on?.deps, query: on ? on.wrap(signedIn(made.user)) : signedIn(made.user) });
const forget = async (made: Made, on?: Side) => said(await db!.call(made.user, "DELETE", "/me", undefined, as(made, on)));
const send = async (made: Made, on?: Side) =>
  said(await db!.call(made.user, "POST", `/conversations/${made.room}/messages`, { text: "hello" }, as(made, on), { env: { QUEUE_BACKEND: "redis" } }));
const apply = async (made: Made, on?: Side) => said(await db!.call(made.user, "POST", `/postings/${made.posting}/apply`, {}, as(made, on)));

const count = async (sql: string, made: Made): Promise<number> => Number((await db!.pg.query(sql, [made.user.id])).rows[0].n);
const rows = async (made: Made) => ({
  // The index job of an application goes on: a restored account finds its files.
  live: await count("SELECT count(*)::int AS n FROM ai_jobs WHERE user_id = $1 AND type = 'chat' AND status IN ('QUEUED', 'RETRY', 'RUNNING')", made),
  jobs: await count("SELECT count(*)::int AS n FROM ai_jobs WHERE user_id = $1", made),
  applications: await count("SELECT count(*)::int AS n FROM applications WHERE user_id = $1", made),
  messages: await count("SELECT count(*)::int AS n FROM messages WHERE user_id = $1", made),
  holds: await count("SELECT count(*)::int AS n FROM credit_reservations WHERE user_id = $1", made),
});

for (const [name, other, done] of [["a send", send, "202"], ["an apply", apply, "201"]] as const) {
  test(`an account deletion beside ${name}: in every order it is done before the mark, or refused and leaves nothing`, skip, async (t) => {
    const wrong: Array<string> = [];
    for (const heldDeletion of [false, true]) {
      for (const { at, statement, held, free, errors, made } of await everyOrder(db!.pg, prepare, heldDeletion ? forget : other, heldDeletion ? other : forget)) {
        const [deleted, request] = heldDeletion ? [held, free] : [free, held];
        const left = await rows(made);
        const line = `${heldDeletion ? "deletion" : name} held before ${at} "${statement}": deletion ${deleted}, ${name} ${request}, ${JSON.stringify(left)}; ${errors.join(" | ")}`;
        t.diagnostic(line);
        const refused = request === "401 UNAUTHENTICATED" && left.jobs + left.applications + left.messages + left.holds === 0;
        if (deleted !== "204" || !(refused || request === done) || left.live > 0 || left.applications > 1) {wrong.push(line);}
      }
    }
    assert.deepEqual(wrong, []);
  });
}

test("an account that signs in again after a deletion can send and apply at once", skip, async () => {
  const made = await prepare();
  assert.equal(await forget(made), "204");
  // What a sign-in does to the mark.
  await db!.pg.query("UPDATE users SET deletion_requested_at = NULL WHERE id = $1", [made.user.id]);
  assert.deepEqual([await send(made), await apply(made)], ["202", "201"]);
});
