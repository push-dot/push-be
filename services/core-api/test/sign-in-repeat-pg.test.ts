// A repeated sign-in request on a migrated Postgres (BILLING_PG_URL), through the whole request path, for the five
// calls that spend a code or a token.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, test } from "node:test";

import type { Transaction } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const PASSWORD = "a-long-password-1";
const REVIEW_PHONE = `+8210${randomInt(10_000_000, 99_999_999)}`;
const REVIEW_CODE = "246810";
const ENV: CoreEnv = { APP_ENV: "production", AI_SHARED_SECRET: "test-secret", BOT_REVIEW_PHONE: REVIEW_PHONE, BOT_REVIEW_CODE: REVIEW_CODE };

let pg: LivePg | undefined;
const made = { emails: [] as Array<string>, phones: [REVIEW_PHONE], keys: [] as Array<string> };
after(async () => {
  if (!pg) {return;}
  await pg.query("DELETE FROM sign_in_repeats WHERE key = ANY($1::uuid[])", [made.keys]);
  await pg.query("DELETE FROM users WHERE email = ANY($1::text[]) OR phone = ANY($2::text[])", [made.emails, made.phones]);
  await pg.query("DELETE FROM email_signups WHERE email = ANY($1::text[])", [made.emails]);
  await pg.close();
});

const sent = new Map<string, string>();
const tokens = new Map<string, string>();
let sends = 0;
let transaction: Transaction | undefined;
/** A promise and what resolves it. */
const signal = () => {
  const held = { fire: (): void => {} };
  const fired = new Promise<void>((resolve) => { held.fire = resolve; });
  return { fired, fire: (): void => held.fire() };
};
const commit: Transaction = (work) => {
  assert.ok(pg?.transaction);
  return pg.transaction(work);
};
const later = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);

type Call = { key?: string; now?: Date };
type Body = { [field: string]: string | boolean };
const post = async (path: string, body: Body, { key, now }: Call = {}) => {
  resetLimits();
  pg ??= await livePg(URL_ ?? "");
  const headers = new Headers({
    "content-type": "application/json", "cf-connecting-ip": `10.${randomInt(250)}.${randomInt(250)}.${randomInt(250)}`,
  });
  if (key !== undefined) {headers.set("idempotency-key", key);}
  const res = await handle(new Request("https://core.example/api/v1/auth/" + path, { method: "POST", headers, body: JSON.stringify(body) }), ENV, {
    query: pg.query,
    transaction: transaction ?? commit,
    now: () => now ?? new Date(),
    mailer: {
      send: async (mail) => {
        sends += 1;
        sent.set(mail.to, /\d{6}/.exec(mail.text)?.[0] ?? "");
        tokens.set(mail.to, /token=([^\s]+)/.exec(mail.text)?.[1] ?? "");
      },
    },
    sms: { send: async (phone, code) => { sends += 1; sent.set(phone, code); } },
  });
  const text = await res.text();
  const json: { data?: { accessToken?: string; token?: string; phone?: string; created?: boolean; user?: { id: string } }; error?: { code: string } } = text ? JSON.parse(text) : {};
  return { status: res.status, data: json.data, code: json.error?.code };
};

const key = (): string => {
  const made_ = randomUUID();
  made.keys.push(made_);
  return made_;
};
const address = (): string => {
  const email = `${randomUUID()}@repeat.example`;
  made.emails.push(email);
  return email;
};
const number = (): string => {
  const phone = `+8210${randomInt(10_000_000, 99_999_999)}`;
  made.phones.push(phone);
  return phone;
};

const signup = async (): Promise<{ email: string; code: string }> => {
  const email = address();
  const res = await post("email/signup", { email, accountType: "EMPLOYER", displayName: "a", termsVersion: TERMS_VERSION, agreeTerms: true });
  assert.equal(res.status, 202, res.code);
  return { email, code: sent.get(email) ?? "" };
};
const ticket = async (): Promise<{ email: string; token: string }> => {
  const { email, code } = await signup();
  const res = await post("email/signup/code", { email, code });
  return { email, token: res.data?.token ?? "" };
};
// The business step asks the tax office, so its result is written straight to the pending signup.
const passBusiness = async (email: string): Promise<void> => {
  await pg!.query("UPDATE email_signups SET b_no = $2, company_name = 'c', business_verified_at = now() WHERE email = $1",
    [email, String(randomInt(1_000_000_000, 9_999_999_999))]);
};
const phoneStep = async (): Promise<{ email: string; body: { token: string; phone: string; code: string } }> => {
  const { email, token } = await ticket();
  await passBusiness(email);
  const phone = number();
  assert.equal((await post("email/signup/phone/send", { token, phone })).status, 202);
  return { email, body: { token, phone, code: sent.get(phone) ?? "" } };
};

/** One ready-to-send request per call, with another body that could also be sent. */
const CALLS: Array<{ path: string; status: number; prepare: () => Promise<Body> }> = [
  {
    path: "email/password-reset/confirm", status: 204,
    prepare: async () => {
      const step = await phoneStep();
      assert.equal((await post("email/signup/phone", step.body)).status, 200);
      assert.equal((await post("email/verify", { token: step.body.token, password: PASSWORD })).status, 200);
      assert.equal((await post("email/password-reset", { email: step.email })).status, 202);
      return { token: decodeURIComponent(tokens.get(step.email) ?? ""), password: "another-password-2" };
    },
  },
  {
    path: "email/verify", status: 200,
    prepare: async () => {
      const step = await phoneStep();
      assert.equal((await post("email/signup/phone", step.body)).status, 200);
      return { token: step.body.token, password: PASSWORD };
    },
  },
  { path: "email/signup/code", status: 200, prepare: async () => signup() },
  { path: "email/signup/phone", status: 200, prepare: async () => (await phoneStep()).body },
  {
    path: "phone/verify", status: 200,
    prepare: async () => {
      const phone = number();
      assert.equal((await post("phone/send", { phone })).status, 202);
      return { phone, code: sent.get(phone) ?? "" };
    },
  },
];

for (const { path, status, prepare } of CALLS) {
  test(`${path}: a repeat answers as the first try did, and only for its body, key and ten minutes`, SKIP, async () => {
    const body = await prepare();
    const used = key();
    const first = await post(path, body, { key: used });
    assert.equal(first.status, status, first.code);
    const before = sends;
    const again = await post(path, body, { key: used });
    assert.equal(again.status, status, again.code);
    assert.equal(sends, before, "a repeat sends nothing");
    assert.equal(again.data?.user?.id, first.data?.user?.id);
    assert.equal(again.data?.created, first.data?.created);
    assert.equal(again.data?.phone, first.data?.phone);
    if (first.data?.accessToken) {assert.notEqual(again.data?.accessToken, first.data.accessToken);}
    if (first.data?.token) {assert.ok(again.data?.token && again.data.token !== first.data.token);}

    const other = await post(path, { ...body, extra: "x" }, { key: used });
    assert.deepEqual([other.status, other.code], [409, "IDEMPOTENCY_CONFLICT"]);

    const today = await post(path, body);
    assert.ok(today.status === 400 || today.status === 401, String(today.status));
    assert.equal((await post(path, body, { key: "not-a-uuid" })).status, today.status);
    assert.equal((await post(path, body, { key: used, now: later(11) })).status, today.status);
  });

  test(`${path}: of two at the same moment one works, and a try that did not commit can be repeated`, SKIP, async () => {
    const body = await prepare();
    const used = key();
    // Everything the step writes is in one transaction: when the commit is lost, the code or token is still unspent.
    transaction = (work) => commit(async (q) => {
      await work(q);
      throw new Error("commit lost");
    });
    assert.equal((await post(path, body, { key: used })).status, 500);

    const gate = signal();
    const inside = signal();
    transaction = async (work) => {
      inside.fire();
      await gate.fired;
      return commit(work);
    };
    const first = post(path, body, { key: used });
    await Promise.race([inside.fired, first.then((res) => {
      transaction = undefined;
      assert.fail(`the first request ended before its transaction: ${res.status} ${res.code}`);
    })]);
    const second = await post(path, body, { key: used });
    assert.deepEqual([second.status, second.code], [409, "IDEMPOTENCY_CONFLICT"]);
    gate.fire();
    assert.equal((await first).status, status);
    transaction = undefined;
  });
}

test("the review login is repeated the same way", SKIP, async () => {
  const body = { phone: REVIEW_PHONE, code: REVIEW_CODE };
  const used = key();
  const first = await post("phone/verify", body, { key: used });
  const again = await post("phone/verify", body, { key: used });
  assert.deepEqual([first.status, again.status], [200, 200]);
  assert.equal(again.data?.user?.id, first.data?.user?.id);
  assert.equal(again.data?.created, first.data?.created);
});

test("an account that waits for deletion gets no session from a repeat, and the row goes with the account", SKIP, async () => {
  const body = await CALLS[4].prepare();
  const used = key();
  const first = await post("phone/verify", body, { key: used });
  const id = first.data?.user?.id;
  await pg!.query("UPDATE users SET deletion_requested_at = now() WHERE id = $1", [id]);
  const again = await post("phone/verify", body, { key: used });
  assert.deepEqual([again.status, again.code], [400, "PHONE_CODE_INVALID"]);
  const next = key();
  const fresh = number();
  await post("phone/send", { phone: fresh });
  const made_ = await post("phone/verify", { phone: fresh, code: sent.get(fresh) ?? "" }, { key: next });
  await pg!.query("DELETE FROM users WHERE id = $1", [made_.data?.user?.id]);
  assert.equal((await pg!.query("SELECT key FROM sign_in_repeats WHERE key = $1", [next])).rows.length, 0);
});

test("the table holds no password, code, token, phone number or mail address", SKIP, async () => {
  const secrets = [PASSWORD, "another-password-2", REVIEW_CODE, REVIEW_PHONE];
  for (const { path, prepare } of CALLS) {
    const body = await prepare();
    assert.ok((await post(path, body, { key: key() })).status < 300);
    secrets.push(...Object.values(body).map(String));
  }
  const rows = (await pg!.query("SELECT * FROM sign_in_repeats WHERE key = ANY($1::uuid[])", [made.keys])).rows;
  assert.ok(rows.length >= CALLS.length);
  const held = rows.flatMap((row) => Object.values(row).map(String));
  for (const secret of [...secrets, ...made.emails, ...made.phones]) {
    assert.equal(held.some((value) => value.includes(secret)), false);
  }
});
