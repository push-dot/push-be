import { DriverError } from "../src/driver.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import type { BrowserActionInput, BrowserUsageInput } from "../src/core.ts";
import type { BrowserDriver, DriverOpenOptions, DriverSnapshot, FieldFill } from "../src/driver.ts";
import { formHash, sanitizeForm } from "../src/policy.ts";
import { BrowserSession } from "../src/session.ts";
import type { DoState, DoStorage, StoredValue } from "../src/session-parts.ts";
import type { BrowserEnv, StorageState } from "../src/types.ts";

function deferred<T>() {
  let resolve = (_value: T | PromiseLike<T>): void => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const USER = "11111111-1111-4111-8111-111111111111";
const APPROVAL = "22222222-2222-4222-8222-222222222222";
const DOMAIN = "shop.example.test";

class MemoryStorage implements DoStorage {
  data = new Map<string, StoredValue>();
  alarm: number | null = null;
  async get(key: string): Promise<StoredValue> {
    return this.data.get(key) ?? null;
  }
  async put(key: string, value: StoredValue): Promise<void> {this.data.set(key, value);}
  async delete(key: string): Promise<void> {this.data.delete(key);}
  async setAlarm(time: number): Promise<void> {this.alarm = time;}
  async getAlarm(): Promise<number | null> {return this.alarm;}
}

class FakeCore {
  stored: StorageState | null = null;
  saved: Array<{ domain: string; state: StorageState }> = [];
  actions: Array<BrowserActionInput> = [];
  async loadStorage(): Promise<StorageState> {
    return this.stored ?? { cookies: [], origins: [] };
  }
  async saveStorage(domain: string, state: StorageState): Promise<void> {
    this.saved.push({ domain, state });
  }
  async recordAction(input: BrowserActionInput): Promise<void> {
    this.actions.push(input);
  }
  usage: Array<BrowserUsageInput> = [];
  creditsLeft = true;
  usageDown = false;
  async recordUsage(input: BrowserUsageInput): Promise<boolean> {
    if (this.usageDown) {throw new Error("core is down");}
    this.usage.push(input);
    return this.creditsLeft;
  }
}

const baseSnapshot = (): DriverSnapshot => ({
  url: `https://${DOMAIN}/apply`,
  title: "지원서",
  text: "지원서를 작성해 주세요",
  frameSrcs: [],
  elements: [
    { i: 0, role: "input", label: "이름", field: "other" },
    { i: 1, role: "input", label: "비밀번호", field: "secret" },
    { i: 2, role: "button", label: "제출" },
    { i: 3, role: "button", label: "결제하기" },
  ],
  form: {
    url: `https://${DOMAIN}/apply`,
    fields: [
      { label: "이름", kind: "text", value: "홍길동" },
      { label: "비밀번호", kind: "secret", value: "••••", present: true, length: 7 },
    ],
  },
});

class FakeDriver implements BrowserDriver {
  sessionId: string | null = "session-1";
  opened: Array<DriverOpenOptions> = [];
  fills: Array<Array<FieldFill>> = [];
  clicks: Array<string> = [];
  closed = 0;
  reconnects: Array<string> = [];
  reconnectResult = true;
  snapshotValue = baseSnapshot();
  fillGate: Promise<void> | null = null;
  active = 0;
  maxActive = 0;
  storage: StorageState = {
    cookies: [
      { name: "sid", value: "secret", domain: DOMAIN },
      { name: "g", value: "x", domain: ".google.com" },
    ],
    origins: [],
  };

  async open(options: DriverOpenOptions): Promise<void> {this.opened.push(options);}
  async reconnect(sessionId: string): Promise<boolean> {
    this.reconnects.push(sessionId);
    return this.reconnectResult;
  }
  async snapshot(): Promise<DriverSnapshot> {return this.snapshotValue;}
  async fillFields(fields: Array<FieldFill>): Promise<void> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (this.fillGate) {await this.fillGate;}
      this.fills.push(fields);
    } finally {
      this.active -= 1;
    }
  }
  async clickSubmit(label: string): Promise<void> {this.clicks.push(label);}
  async screenshotMasked(): Promise<Uint8Array> {return new Uint8Array([0xff, 0xd8, 0xff]);}
  async liveView(): Promise<string> {return "https://live.browser.run/ui/view?mode=tab&jwt=test";}
  async storageState(): Promise<StorageState> {return this.storage;}
  async close(): Promise<void> {this.closed += 1;}
}

function setup(options: { now?: () => number } = {}) {
  const storage = new MemoryStorage();
  const state: DoState = { storage, waitUntil: () => undefined };
  const env: BrowserEnv = { BROWSER_KEEP_ALIVE_MS: "600_000", BROWSER_IDLE_MS: "300_000" };
  const driver = new FakeDriver();
  const core = new FakeCore();
  const session = new BrowserSession(state, env, {
    driverFactory: () => driver,
    coreFactory: () => core,
    now: options.now,
  });
  return { session, storage, driver, core };
}

async function call(
  session: BrowserSession,
  path: string,
  body: unknown,
  userId = USER,
): Promise<{ status: number; body: any }> {
  const response = await session.fetch(
    new Request(`https://browser.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-push-browser-user": userId },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() };
}

async function open(session: BrowserSession) {
  const result = await call(session, "/session/open", { domain: DOMAIN });
  assert.equal(result.body.status, "ok");
  return result.body;
}

test("open binds the site, loads its cookies, and passes guardrails without a user agent", async () => {
  const { session, driver, core } = setup();
  core.stored = {
    cookies: [
      { name: "sid", value: "secret", domain: DOMAIN },
      { name: "g", value: "x", domain: ".google.com" },
    ],
    origins: [],
  };
  const result = await open(session);
  assert.ok(result.snapshotId);
  assert.equal(driver.opened.length, 1);
  const options = driver.opened[0];
  assert.equal(options.domain, DOMAIN);
  assert.deepEqual(options.allowedDomains, [DOMAIN, `*.${DOMAIN}`]);
  assert.equal(options.keepAliveMs, 600_000);
  assert.deepEqual(options.storage.cookies.map((c) => c.name), ["sid"]);
  assert.equal("userAgent" in options, false);
  assert.equal(core.actions.at(-1)?.action, "open");
});

test("a Google domain is refused before a browser starts", async () => {
  const { session, driver } = setup();
  for (const domain of ["google.com", "https://accounts.google.com/signin", "google.co.kr"]) {
    const result = await call(session, "/session/open", { domain });
    assert.equal(result.body.status, "refused");
  }
  assert.equal(driver.opened.length, 0);
});

test("a stale snapshot id cannot fill or submit", async () => {
  const { session, driver } = setup();
  await open(session);
  const stale = "00000000-0000-4000-8000-000000000000";
  const fill = await call(session, "/session/fill", { snapshotId: stale, fields: { 이름: "김철수" } });
  assert.equal(fill.body.status, "changed");
  assert.equal(driver.fills.length, 0);

  const submit = await call(session, "/session/submit", {
    snapshotId: stale,
    formHash: "00",
    label: "제출",
    approvalId: APPROVAL,
  });
  assert.equal(submit.body.status, "changed");
  assert.equal(driver.clicks.length, 0);
});

test("submit requires an approval id, a matching form hash, and a non-forbidden label", async () => {
  const { session, driver, core } = setup();
  const opened = await open(session);
  const snapshotId = opened.snapshotId;
  const snapshot = opened.snapshot;
  const hash = await formHash(sanitizeForm(snapshot.form));

  const noApproval = await call(session, "/session/submit", {
    snapshotId, formHash: hash, label: "제출",
  });
  assert.equal(noApproval.status, 403);
  assert.equal(driver.clicks.length, 0);

  const forbidden = await call(session, "/session/submit", {
    snapshotId, formHash: hash, label: "결제하기", approvalId: APPROVAL,
  });
  assert.equal(forbidden.body.status, "refused");
  assert.equal(forbidden.body.reason, "FORBIDDEN_ACTION");
  assert.equal(driver.clicks.length, 0);
  assert.equal(core.actions.at(-1)?.refusalReason, "FORBIDDEN_ACTION");

  driver.snapshotValue = {
    ...baseSnapshot(),
    form: {
      url: `https://${DOMAIN}/apply`,
      fields: [{ label: "이름", kind: "text", value: "바뀐값" }],
    },
  };
  const changed = await call(session, "/session/submit", {
    snapshotId, formHash: hash, label: "제출", approvalId: APPROVAL,
  });
  assert.equal(changed.body.status, "changed");
  assert.equal(driver.clicks.length, 0);
});

test("an approved submit with the same form clicks once and records the action", async () => {
  const { session, driver, core } = setup();
  const opened = await open(session);
  const hash = await formHash(sanitizeForm(opened.snapshot.form));
  const result = await call(session, "/session/submit", {
    snapshotId: opened.snapshotId,
    formHash: hash,
    label: "제출",
    approvalId: APPROVAL,
  });
  assert.equal(result.body.status, "submitted");
  assert.deepEqual(driver.clicks, ["제출"]);
  const action = core.actions.at(-1);
  assert.equal(action?.action, "submit");
  assert.equal(action?.outcome, "submitted");
  assert.equal(action?.approvalId, APPROVAL);
  assert.equal(action?.formHash, hash);
  assert.ok(!JSON.stringify(core.actions).includes("홍길동"));
});

test("a checkout page refuses filling even when the caller asks", async () => {
  const { session, driver } = setup();
  const opened = await open(session);
  driver.snapshotValue = { ...baseSnapshot(), url: `https://${DOMAIN}/checkout` };
  const result = await call(session, "/session/fill", {
    snapshotId: opened.snapshotId, fields: { 이름: "김철수" },
  });
  assert.deepEqual(result.body, { status: "refused", reason: "FORBIDDEN_ACTION" });
  assert.equal(driver.fills.length, 0);
});

test("captcha pages block fill and submit", async () => {
  const { session, driver } = setup();
  const opened = await open(session);
  driver.snapshotValue = { ...baseSnapshot(), text: "보안문자를 입력하세요" };
  const fill = await call(session, "/session/fill", {
    snapshotId: opened.snapshotId, fields: { 이름: "김철수" },
  });
  assert.deepEqual(fill.body, { status: "blocked", reason: "captcha" });
  const submit = await call(session, "/session/submit", {
    snapshotId: opened.snapshotId,
    formHash: "00",
    label: "제출",
    approvalId: APPROVAL,
  });
  assert.deepEqual(submit.body, { status: "blocked", reason: "captcha" });
  assert.equal(driver.fills.length, 0);
  assert.equal(driver.clicks.length, 0);
});

test("concurrent requests for one user are serialized by the object", async () => {
  const { session, driver } = setup();
  const opened = await open(session);
  const gate = deferred<void>();
  driver.fillGate = gate.promise;
  const first = call(session, "/session/fill", {
    snapshotId: opened.snapshotId, fields: { 이름: "첫째" },
  });
  const second = call(session, "/session/fill", {
    snapshotId: opened.snapshotId, fields: { 이름: "둘째" },
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  assert.equal(driver.maxActive, 1);
  assert.equal(driver.fills.length, 0);
  gate.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(driver.maxActive, 1);
  assert.equal(firstResult.body.status, "ok");
  // The first fill rotated the snapshot id, so the queued call is stale, not applied.
  assert.equal(secondResult.body.status, "changed");
  assert.deepEqual(driver.fills, [[{ label: "이름", value: "첫째" }]]);
});

test("an idle alarm saves the site cookies and closes the browser", async () => {
  let now = 1_000_000;
  const { session, driver, core, storage } = setup({ now: () => now });
  await open(session);
  now += 300_001;
  await session.alarm();
  assert.equal(core.saved.length, 1);
  assert.equal(core.saved[0].domain, DOMAIN);
  assert.deepEqual(core.saved[0].state.cookies.map((c) => c.name), ["sid"]);
  assert.equal(driver.closed, 1);
  assert.equal(storage.data.get("session"), null);
});

test("a restarted object reconnects to the same Browser Run session", async () => {
  const { session, driver, storage } = setup();
  await open(session);
  assert.equal(driver.reconnects.length, 0);

  const nextDriver = new FakeDriver();
  const next = new BrowserSession(
    { storage, waitUntil: () => undefined },
    {},
    {
      driverFactory: () => nextDriver,
      coreFactory: () => new FakeCore(),
    },
  );
  const result = await call(next, "/session/snapshot", {});
  assert.equal(result.body.status, "ok");
  assert.deepEqual(nextDriver.reconnects, ["session-1"]);
});

test("live view is a short-lived URL from Browser Run", async () => {
  const { session } = setup();
  await open(session);
  const result = await call(session, "/session/live-view", {});
  assert.equal(result.body.status, "live_view");
  assert.match(result.body.url, /^https:\/\/live\.browser\.run\//);
  assert.equal(result.body.expiresInMs, 60_000);
});

test("close saves cookies and forgets the session", async () => {
  const { session, driver, core, storage } = setup();
  await open(session);
  const result = await call(session, "/session/close", {});
  assert.deepEqual(result.body, { status: "closed" });
  assert.equal(core.saved.length, 1);
  assert.equal(driver.closed, 1);
  assert.equal(storage.data.get("session"), null);
});

test("fill and submit are refused when the intent audit cannot be recorded", async () => {
  const { session, driver, core } = setup();
  const opened = await open(session);
  core.recordAction = async () => {
    throw new Error("core unavailable");
  };
  const fill = await call(session, "/session/fill", {
    snapshotId: opened.snapshotId, fields: { 이름: "김철수" },
  });
  assert.deepEqual(fill.body, { status: "refused", reason: "AUDIT_UNAVAILABLE" });
  assert.equal(driver.fills.length, 0);

  const snapshot = await call(session, "/session/snapshot", {});
  const hash = await formHash(sanitizeForm(snapshot.body.snapshot.form));
  const submit = await call(session, "/session/submit", {
    snapshotId: snapshot.body.snapshotId,
    formHash: hash,
    label: "제출",
    approvalId: APPROVAL,
  });
  assert.deepEqual(submit.body, { status: "refused", reason: "AUDIT_UNAVAILABLE" });
  assert.equal(driver.clicks.length, 0);
});

test("an approved submit records the attempt before clicking and the result after", async () => {
  const { session, driver, core } = setup();
  const opened = await open(session);
  const order: Array<string> = [];
  core.recordAction = async (input) => {
    core.actions.push(input);
    order.push(input.outcome);
  };
  driver.clickSubmit = async (label) => {
    driver.clicks.push(label);
    order.push("click");
  };
  const hash = await formHash(sanitizeForm(opened.snapshot.form));
  const result = await call(session, "/session/submit", {
    snapshotId: opened.snapshotId,
    formHash: hash,
    label: "제출",
    approvalId: APPROVAL,
  });
  assert.equal(result.body.status, "submitted");
  assert.deepEqual(order, ["attempted", "click", "submitted"]);
});

test("live view locks fill and submit until handover ends or ten minutes pass", async () => {
  let now = 1_000_000;
  const { session, driver, storage } = setup({ now: () => now });
  const opened = await open(session);
  await call(session, "/session/live-view", {});
  assert.equal(storage.data.get("handoverUntil"), now + 10 * 60_000);

  const fill = await call(session, "/session/fill", {
    snapshotId: opened.snapshotId, fields: { 이름: "김철수" },
  });
  assert.deepEqual(fill.body, { status: "refused", reason: "HANDOVER" });
  const submit = await call(session, "/session/submit", {
    snapshotId: opened.snapshotId,
    formHash: "00",
    label: "제출",
    approvalId: APPROVAL,
  });
  assert.deepEqual(submit.body, { status: "refused", reason: "HANDOVER" });
  assert.equal(driver.fills.length, 0);
  assert.equal(driver.clicks.length, 0);

  const ended = await call(session, "/session/handover-end", {});
  assert.deepEqual(ended.body, { status: "ok" });
  assert.equal(storage.data.has("handoverUntil"), false);
  const afterEnd = await call(session, "/session/fill", {
    snapshotId: opened.snapshotId, fields: { 이름: "김철수" },
  });
  assert.equal(afterEnd.body.status, "ok");
  const endSnapshot = await call(session, "/session/snapshot", {});
  const endHash = await formHash(sanitizeForm(endSnapshot.body.snapshot.form));
  const endSubmit = await call(session, "/session/submit", {
    snapshotId: endSnapshot.body.snapshotId,
    formHash: endHash,
    label: "제출",
    approvalId: APPROVAL,
  });
  assert.equal(endSubmit.body.status, "submitted");

  await call(session, "/session/live-view", {});
  now += 10 * 60_000 + 1;
  const snapshot = await call(session, "/session/snapshot", {});
  const expiryFill = await call(session, "/session/fill", {
    snapshotId: snapshot.body.snapshotId, fields: { 이름: "김철수" },
  });
  assert.equal(expiryFill.body.status, "ok");
  const expirySnapshot = await call(session, "/session/snapshot", {});
  const expiryHash = await formHash(sanitizeForm(expirySnapshot.body.snapshot.form));
  const afterExpiry = await call(session, "/session/submit", {
    snapshotId: expirySnapshot.body.snapshotId,
    formHash: expiryHash,
    label: "제출",
    approvalId: APPROVAL,
  });
  assert.equal(afterExpiry.body.status, "submitted");
});

const JOB = "33333333-3333-4333-8333-333333333333";
const minutes = (n: number): number => n * 60_000;

test("a browser is one charge that grows with each step and ends with the close", async () => {
  let now = 1_000_000;
  const { session, core } = setup({ now: () => now });
  await call(session, "/session/open", { domain: DOMAIN, jobId: JOB });
  now += 10_000;
  await call(session, "/session/snapshot", { jobId: JOB });
  now += 5500;
  await call(session, "/session/close", {});
  assert.equal(new Set(core.usage.map((one) => one.id)).size, 1);
  assert.deepEqual([core.usage.at(-1)?.ms, core.usage.at(-1)?.jobId], [15_500, JOB]);
  const count = core.usage.length;
  now += minutes(30);
  await session.alarm();
  assert.equal(core.usage.length, count);
});

test("waiting for the user counts until the idle limit; the time until the alarm does not", async () => {
  let now = 1_000_000;
  const { session, core, driver } = setup({ now: () => now });
  await open(session);
  now += minutes(4);
  await session.alarm();
  assert.equal(driver.closed, 0);
  now += minutes(1) + 40_000;
  await session.alarm();
  assert.deepEqual([driver.closed, core.usage.at(-1)?.ms], [1, minutes(5)]);
});

test("a restarted object closes the idle browser it finds and charges it to the same user, also when Cloudflare closed it", async () => {
  for (const alive of [true, false]) {
    let now = 1_000_000;
    const { session, storage, core } = setup({ now: () => now });
    await open(session);
    const next = new FakeDriver();
    next.reconnectResult = alive;
    const users: Array<string> = [];
    const restarted = new BrowserSession({ storage, waitUntil: () => undefined }, {}, {
      driverFactory: () => next, now: () => now, coreFactory: (_env, userId) => { users.push(userId); return core; },
    });
    now += minutes(20);
    await restarted.alarm();
    assert.deepEqual([new Set(core.usage.map((one) => one.id)).size, core.usage.at(-1)?.ms, next.closed], [1, minutes(5), 1]);
    assert.deepEqual([...new Set(users)], [USER]);
    assert.equal(storage.data.get("session"), null);
  }
});

test("a site that did not open costs nothing and leaves no browser open", async () => {
  const { session, driver, core } = setup();
  driver.open = () => Promise.reject(new Error("no answer"));
  assert.equal((await call(session, "/session/open", { domain: DOMAIN })).status, 500);
  assert.deepEqual([core.usage.length, driver.closed], [0, 1]);
});

test("without credits left the step still answers, then the browser closes", async () => {
  const { session, driver, core, storage } = setup();
  await open(session);
  core.creditsLeft = false;
  const last = await call(session, "/session/snapshot", {});
  assert.deepEqual([last.body.status, last.body.creditsUsedUp, driver.closed, storage.data.get("session")], ["ok", true, 1, null]);
  assert.equal((await call(session, "/session/snapshot", {})).body.error.code, "NO_SESSION");
});

test("time that core did not take is reported again by the alarm", async () => {
  let now = 1_000_000;
  const { session, core, storage } = setup({ now: () => now });
  await open(session);
  const [{ id }] = core.usage;
  core.usageDown = true;
  now += 30_000;
  await call(session, "/session/close", {});
  await session.alarm();
  core.usageDown = false;
  now += minutes(3);
  await session.alarm();
  await session.alarm();
  assert.deepEqual([core.usage.length, core.usage.at(-1)?.id, core.usage.at(-1)?.ms], [2, id, 30_000]);
  assert.equal(storage.data.has("unpaid"), false);
});

test("a submit repeated after a stop never clicks again", async () => {
  for (const stopped of [true, false]) {
    const { session, storage, driver } = setup();
    const opened = await open(session);
    const body = {
      snapshotId: opened.snapshotId,
      formHash: await formHash(sanitizeForm(opened.snapshot.form)),
      label: "제출",
      approvalId: APPROVAL,
    };
    const put = storage.put.bind(storage);
    if (stopped) {
      storage.put = async (key, value) => {
        if (JSON.stringify(value).includes("submitted")) {throw new Error("stopped");}
        await put(key, value);
      };
    }
    await call(session, "/session/submit", body).catch(() => null);
    storage.put = put;
    const again = await call(session, "/session/submit", body);
    assert.equal(again.body.status, stopped ? "unknown" : "submitted");
    assert.deepEqual(driver.clicks, ["제출"]);
  }
});

test("a step that ends on an unexpected or a browser error leaves a line without its message", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const { session, driver } = setup();
  const opened = await open(session);
  driver.fillFields = async () => { throw new TypeError("text of the person"); };
  const filled = await call(session, "/session/fill", { snapshotId: opened.snapshotId, fields: { 이름: "김철수" } });
  assert.equal(filled.body.reason, "FILL_FAILED");
  driver.liveView = async () => { throw new DriverError("LIVE_VIEW_FAILED"); };
  assert.equal((await call(session, "/session/live-view", {})).status, 500);
  assert.deepEqual(logged.mock.calls.map((entry) => entry.arguments[0]), ["browser fill failed", "browser session error"]);
  assert.doesNotMatch(JSON.stringify(logged.mock.calls.map((entry) => entry.arguments)), /text of the person|김철수/);
});

test("a click that ends on an unexpected error leaves a line", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const { session, driver } = setup();
  const opened = await open(session);
  driver.clickSubmit = async () => { throw new TypeError("text of the person"); };
  const sent = await call(session, "/session/submit", {
    snapshotId: opened.snapshotId, formHash: await formHash(sanitizeForm(opened.snapshot.form)), label: "제출", approvalId: APPROVAL,
  });
  assert.equal(sent.body.reason, "CLICK_FAILED");
  assert.deepEqual(logged.mock.calls.map((entry) => entry.arguments[0]), ["browser click failed"]);
});
