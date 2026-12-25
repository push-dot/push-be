import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from "../src/handler.ts";
import worker from "../src/index.ts";
import type { Deps, FrontEnv } from "../src/handler.ts";
import { complete } from "./fakes.ts";

const CONV = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const JOB = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NOW = new Date("2026-10-22T00:00:00Z");

const env = (core: (request: Request) => Promise<Response>): FrontEnv => ({
  DATABASE_URL: "postgres://example",
  CORE: { fetch: core },
  APP_ENV: "production",
  SSE_MAX_POLLS: "3",
});

const acceptedCore = async () => new Response(JSON.stringify({
  data: { id: JOB, status: "QUEUED", result: { kind: "CHAT_MESSAGE", value: { jobId: JOB } } },
}), { status: 202, headers: { "content-type": "application/json" } });

const send = (): Request => new Request(
  `https://push-be.example/api/v1/conversations/${CONV}/messages/stream`,
  {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify({ text: "안녕", accessMode: "AUTO" }),
  },
);

function assertBody<T>(_value: unknown): asserts _value is T { /* the test's own assertions check the shape it reads */ }

const readJson = async <T>(res: Response): Promise<T> => {
  const body: unknown = await res.json();
  assertBody<T>(body);
  return body;
};

const noop = () => {};

const fakeSlots = () => {
  const rows = new Map<string, Map<string, number>>();
  const calls = { acquire: 0, renew: 0, release: 0 };
  return {
    rows,
    calls,
    slots: {
      async acquire(scope: string, holder: string, cap: number, ttlMs: number): Promise<boolean> {
        calls.acquire++;
        const now = Date.now();
        const holders = rows.get(scope) ?? new Map<string, number>();
        rows.set(scope, holders);
        for (const [name, expiresAt] of holders) {
          if (expiresAt <= now) {holders.delete(name);}
        }
        if (!holders.has(holder) && holders.size >= cap) {return false;}
        holders.set(holder, now + ttlMs);
        return true;
      },
      async renew(scope: string, holder: string, ttlMs: number): Promise<void> {
        calls.renew++;
        const holders = rows.get(scope);
        if (holders?.has(holder)) {holders.set(holder, Date.now() + ttlMs);}
      },
      async release(scope: string, holder: string): Promise<void> {
        calls.release++;
        rows.get(scope)?.delete(holder);
      },
    },
  };
};

const quiet = (slots: Deps["slots"]): Deps => ({
  query: complete(async () => []),
  slots,
  sleep: () => new Promise<void>(() => {}),
  now: () => NOW,
});

test("three streams of one user open, the fourth is refused, and a release frees a slot", async () => {
  resetLimits();
  const fake = fakeSlots();
  const deps = quiet(fake.slots);
  const open: Array<Response> = [];
  for (let i = 0; i < 3; i++) {
    const res = await handle(send(), env(acceptedCore), deps);
    assert.equal(res.status, 200);
    open.push(res);
  }
  const over = await handle(send(), env(acceptedCore), deps);
  assert.equal(over.status, 429);
  assert.equal((await readJson<{ error: { code: string } }>(over)).error.code, "RATE_LIMITED");
  await open[0].body!.cancel();
  const reopened = await handle(send(), env(acceptedCore), deps);
  assert.equal(reopened.status, 200);
  await Promise.all([...open.slice(1), reopened].map((res) => res.body!.cancel()));
});

test("two isolates sharing only the slot rows never pass three open streams", async () => {
  resetLimits();
  const fake = fakeSlots();
  const first = quiet(fake.slots);
  const second = quiet(fake.slots);
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, i) => handle(send(), env(acceptedCore), i % 2 ? first : second)),
  );
  assert.deepEqual(results.map((res) => res.status).sort((a, b) => a - b), [200, 200, 200, 429, 429]);
  const held = [...fake.rows.values()].reduce((total, holders) => total + holders.size, 0);
  assert.equal(held, 3);
  await Promise.all(results.map((res) => res.body?.cancel().catch(() => {})));
});

test("a slot count that cannot be checked refuses the stream with 503", async () => {
  resetLimits();
  const slots = {
    async acquire(): Promise<boolean> { throw new Error("neon down"); },
    async renew(): Promise<void> {},
    async release(): Promise<void> {},
  };
  const res = await handle(send(), env(acceptedCore), quiet(slots));
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "5");
  assert.equal((await readJson<{ error: { code: string } }>(res)).error.code, "TEMPORARILY_UNAVAILABLE");
});

test("release runs exactly once when a stream is cancelled and then ends", async () => {
  resetLimits();
  const fake = fakeSlots();
  let wake: (() => void) | null = null;
  let cancelled = false;
  let markAsleep: () => void = noop;
  const asleep = new Promise<void>((resolve) => { markAsleep = resolve; });
  const res = await handle(send(), env(acceptedCore), {
    query: complete(async () => []),
    slots: fake.slots,
    sleep: () => {
      if (cancelled) {return Promise.resolve();}
      markAsleep();
      return new Promise<void>((resolve) => { wake = resolve; });
    },
    now: () => NOW,
  });
  assert.equal(res.status, 200);
  await asleep;
  const done = res.body!.cancel();
  cancelled = true;
  wake!();
  await done;
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  assert.equal(fake.calls.release, 1);
});

test("without slots the isolate map still caps a token at three streams", async () => {
  resetLimits();
  const deps: Deps = {
    query: complete(async () => []),
    sleep: () => new Promise<void>(() => {}),
    now: () => NOW,
  };
  const open: Array<Response> = [];
  for (let i = 0; i < 3; i++) {
    const res = await handle(send(), env(acceptedCore), deps);
    assert.equal(res.status, 200);
    open.push(res);
  }
  const over = await handle(send(), env(acceptedCore), deps);
  assert.equal(over.status, 429);
  await open[0].body!.cancel();
  const reopened = await handle(send(), env(acceptedCore), deps);
  assert.equal(reopened.status, 200);
  await Promise.all([...open.slice(1), reopened].map((res) => res.body!.cancel()));
});
test("a slot that cannot be renewed does not cut the running stream", async (t) => {
  resetLimits();
  let clock = Date.now();
  t.mock.method(Date, "now", () => (clock += 30_000));
  const fake = fakeSlots();
  let renewals = 0;
  fake.slots.renew = async () => {
    renewals += 1;
    throw new Error("db down");
  };
  const deps: Deps = {
    query: complete(async (sql) => (sql.includes("FROM chat_events") ? [{ seq: 1, type: "done", data: {} }] : [])),
    slots: fake.slots,
    sleep: async () => {},
    now: () => NOW,
  };
  const res = await handle(send(), env(acceptedCore), deps);
  const body = await res.text();
  assert.match(body, /"type": "done"/);
  assert.doesNotMatch(body, /INTERNAL/);
  assert.ok(renewals > 0);
});

// The deployed entry point against a stand-in for Neon's HTTP endpoint, so the real slot statements run.
const stubNeon = (t: { after(fn: () => void): void }, free: boolean): Array<{ query: string; params: Array<unknown> }> => {
  const seen: Array<{ query: string; params: Array<unknown> }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    const call: { query: string; params: Array<unknown> } = JSON.parse(String(init?.body));
    seen.push(call);
    let row: Record<string, string> | undefined;
    if (call.query.includes("concurrency_slot_acquire")) {row = { ok: free ? "t" : "f" };}
    else if (call.query.includes("access_tokens")) {row = { id: CONV, created_at: "2026-01-02T03:04:05Z", expires_at: "2099-01-01T00:00:00Z", hits: "1" };}
    const fields = Object.keys(row ?? {}).map((name) => ({ name, dataTypeID: name === "ok" ? 16 : 25 }));
    return Response.json({ command: "SELECT", rowCount: row ? 1 : 0, rows: row ? [Object.values(row)] : [], fields });
  };
  t.after(() => { globalThis.fetch = original; });
  return seen;
};

const deployed = { ...env(acceptedCore), DATABASE_URL: "postgresql://user:pw@db.example.neon.tech/push", SSE_MAX_POLLS: "1" };

test("the deployed worker opens a stream only with a free slot, and gives the slot back", async (t) => {
  t.mock.method(console, "info", () => {});
  resetLimits();
  stubNeon(t, false);
  assert.equal((await worker.fetch(send(), deployed)).status, 429);

  resetLimits();
  const seen = stubNeon(t, true);
  const res = await worker.fetch(send(), deployed);
  assert.equal(res.status, 200);
  await res.text();
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  const acquired = seen.find((call) => call.query.includes("concurrency_slot_acquire"));
  const released = seen.find((call) => call.query.startsWith("DELETE FROM concurrency_slots"));
  assert.deepEqual(released?.params, acquired?.params.slice(0, 2), seen.map((call) => call.query.slice(0, 40)).join(" | "));
});

test("the deployed worker pushes a running stream's slot expiry out in the database", async (t) => {
  t.mock.method(console, "info", () => {});
  resetLimits();
  let clock = Date.now();
  t.mock.method(Date, "now", () => (clock += 30_000));
  const seen = stubNeon(t, true);
  await (await worker.fetch(send(), deployed)).text();
  const acquired = seen.find((call) => call.query.includes("concurrency_slot_acquire"));
  const renewed = seen.find((call) => call.query.startsWith("UPDATE concurrency_slots"));
  assert.deepEqual(renewed?.params.slice(0, 2), acquired?.params.slice(0, 2), seen.map((call) => call.query.slice(0, 40)).join(" | "));
});
