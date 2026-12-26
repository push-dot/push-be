// Which approval card and which company an internal call may use, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { HttpError } from "../src/http.ts";
import { actAs } from "../src/internal-auth.ts";
import type { CoreEnv } from "../src/types.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const SECRET = "internal-test-secret";
const ENV: CoreEnv = { APP_ENV: "production", INTERNAL_API_SECRET: SECRET };

let pg: LivePg | undefined;
before(async () => { if (URL_) {pg = await livePg(URL_);} });
after(async () => { await pg?.close(); });

const run = async (sql: string, params: Array<unknown>) => (await pg!.query(sql, params)).rows;
const person = async (): Promise<string> => {
  const id = randomUUID();
  await run("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'p')", [id, id]);
  return id;
};
const member = async (): Promise<{ user: string; company: string }> => {
  const user = await person();
  const company = randomUUID();
  await run("INSERT INTO companies (id, name) VALUES ($1,'c')", [company]);
  await run("INSERT INTO company_members (company_id, user_id, role) VALUES ($1,$2,'ADMIN')", [company, user]);
  return { user, company };
};

type Card = { tool?: string; target?: { [field: string]: string | Array<string> }; status?: string; option?: string };
const card = async (user: string, { tool = "apply_to_posting", target = {}, status = "APPROVED", option = "approve" }: Card = {}): Promise<string> => {
  const id = randomUUID();
  await run("INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, option_id, tool_name, tool_args) VALUES ($1,$2,'TOOL_ACTION',$3,'h',$4,$5,$6,$7::jsonb)",
    [id, user, randomUUID(), status, option, tool, JSON.stringify(target)]);
  return id;
};
const consumed = async (id: string): Promise<boolean> => (await run("SELECT consumed_at FROM approvals WHERE id = $1", [id]))[0]?.consumed_at !== null;

// What the card shows, sent with every write here: a field the card names and the call lacks is refused.
const SENT = { documentIds: [], sourceIds: [], category: "c", title: "t", body: "b" };
type Call = { method?: string; path: string; user?: string; company?: string; approval?: string; key?: string; body?: typeof SENT };
/** "allowed", "not an internal call", or the refusal as status and code. */
const answer = async ({ method = "POST", path, user, company, approval, key, body = SENT }: Call): Promise<string> => {
  const headers = new Headers({ "x-push-internal-secret": SECRET, "content-type": "application/json" });
  if (user !== undefined) {headers.set("x-push-act-as", user);}
  if (company !== undefined) {headers.set("x-push-company", company);}
  if (approval !== undefined) {headers.set("x-push-approval", approval);}
  if (key !== undefined) {headers.set("idempotency-key", key);}
  const request = new Request("https://core.example/api/v1" + path, { method, headers, body: method === "GET" ? undefined : JSON.stringify(body) });
  try {
    return (await actAs(request, ENV, pg!.query)) === null ? "not an internal call" : "allowed";
  } catch (error) {
    if (!(error instanceof HttpError)) {throw error;}
    return `${error.status} ${error.code}`;
  }
};
const REFUSED = "403 APPROVAL_REQUIRED";

// A write whose card is bound to the tool and its target, and one that only takes whichever card was given.
const posting = randomUUID();
const WRITES = [
  { name: "a bound write", path: `/postings/${posting}/apply`, made: { tool: "apply_to_posting", target: { posting_id: posting, documentIds: [], sourceIds: [] } } },
  { name: "another write of the AI", path: "/calendar/events", made: {} },
];

for (const { name, path, made } of WRITES) {
  test(`${name}: the card of one person does not serve another`, SKIP, async () => {
    const [a, b] = [await person(), await person()];
    const id = await card(a, made);
    assert.equal(await answer({ path, user: b, approval: id }), REFUSED);
    assert.equal(await consumed(id), false);
    assert.equal(await answer({ path, user: a, approval: id }), "allowed");
  });

  test(`${name}: a card that waits or was refused is no card`, SKIP, async () => {
    const a = await person();
    for (const [status, option] of [["PENDING", "approve"], ["DENIED", "approve"], ["APPROVED", "reject"]]) {
      const id = await card(a, { ...made, status, option });
      assert.equal(await answer({ path, user: a, approval: id }), REFUSED, `${status} ${option}`);
      assert.equal(await consumed(id), false);
    }
  });

  test(`${name}: one card is one write, and its retry`, SKIP, async () => {
    const a = await person();
    const id = await card(a, made);
    const key = randomUUID();
    assert.equal(await answer({ path, user: a, approval: id, key }), "allowed");
    assert.equal(await answer({ path, user: a, approval: id, key }), "allowed");
    assert.equal(await answer({ path, user: a, approval: id, key: randomUUID() }), REFUSED);
    assert.equal(await answer({ path, user: a, approval: id }), REFUSED);
  });

  test(`${name}: a card id that is no id is refused`, SKIP, async () => {
    assert.equal(await answer({ path, user: await person(), approval: "x" }), REFUSED);
  });
}

test("a call without a user, or with an id that is none, acts for nobody", SKIP, async () => {
  const path = "/me/profile";
  const { user, company } = await member();
  assert.equal(await answer({ method: "GET", path }), "not an internal call");
  assert.equal(await answer({ method: "GET", path, company }), "not an internal call");
  assert.equal(await answer({ method: "GET", path, user: "x" }), "401 UNAUTHORIZED");
  assert.equal(await answer({ method: "GET", path, user, company: "x" }), "401 UNAUTHORIZED");
});

test("a company is named only by its own members", SKIP, async () => {
  const x = await member();
  const y = await member();
  const nobody = await person();
  const path = "/postings";
  assert.equal(await answer({ method: "GET", path, user: x.user, company: x.company }), "allowed");
  assert.equal(await answer({ method: "GET", path, user: x.user, company: y.company }), "403 FORBIDDEN");
  assert.equal(await answer({ method: "GET", path, user: nobody, company: x.company }), "403 FORBIDDEN");
});

test("a company write asks for the card from members only, each with their own", SKIP, async () => {
  const x = await member();
  const y = await member();
  const nobody = await person();
  const made = { tool: "create_company_post", target: { category: "c", title: "t", body: "b" } };
  for (const { user } of [x, y]) {
    assert.equal(await answer({ path: "/posts", user }), REFUSED);
    assert.equal(await answer({ path: "/posts", user, approval: await card(user, made) }), "allowed");
  }
  // Without a company the write is not a company write; the route itself decides what a person may post.
  assert.equal(await answer({ path: "/posts", user: nobody }), "allowed");
});
