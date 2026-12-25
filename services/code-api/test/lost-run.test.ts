// A run whose runner is gone: what the session tells core, and what the person reads.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { BlobBucket } from "../src/blobs.ts";
import type { JsonObject } from "../src/http.ts";
import type { PublishStatus } from "../src/publish.ts";
import type { AgentRunner } from "../src/runner.ts";
import { SessionRuntime } from "../src/session.ts";
import { MemoryStore } from "../src/store.ts";

const USER = "12345678-1234-4678-8234-567812345678";
const AT = "2026-12-20T00:00:00.000Z";
const RUN = "aaaaaaaa-0000-4000-8000-000000000001";
const FREE = "작업이 저희 쪽 문제로 끊겼어요. 크레딧은 쓰지 않았어요.";
const CHANGES = "작업이 저희 쪽 문제로 멈췄어요. 바뀐 내용은 확인할 수 있게 남겨 두었어요.";
const SHORT = "작업이 저희 쪽 문제로 끊겼어요.";

const idle: AgentRunner = { run: () => Promise.resolve("completed") };

const bucket = (held: boolean): BlobBucket => ({
  get: () => Promise.resolve(held ? { arrayBuffer: () => Promise.resolve(new ArrayBuffer(1)) } : null),
  put: () => Promise.resolve(null),
  delete: () => Promise.resolve(),
});

/** A session left "running" with no live run, a core that answers `lost`, and what it was asked. */
const world = async (answer: JsonObject, publish: { status: PublishStatus; held: boolean } | null = null) => {
  const asked: Array<[string, JsonObject]> = [];
  const store = new MemoryStore();
  const id = crypto.randomUUID();
  await store.insertSession({ id, ownerUserId: USER, title: "Code", repoFullName: "ada/app", conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: AT });
  await store.addMessage({ id: crypto.randomUUID(), sessionId: id, role: "user", body: "플래그 이름을 바꿔 줘", at: AT });
  await store.setStatus(id, "running", AT, null);
  if (publish) {
    await store.putPublish({
      id: "pub-1", sessionId: id, runId: RUN, status: publish.status, repo: "ada/app", branch: "push/code-aaaaaaaa", baseBranch: "main",
      commitSha: "c0ffee1", title: "t", summary: "s", files: [], diff: "", diffTruncated: false, objectKey: "k", prUrl: null, publishedAs: null,
      error: null, idempotencyKey: null, createdAt: AT, publishedAt: null,
    });
  }
  const runtime = new SessionRuntime(store, idle, () => new Date(AT), {
    secret: "s", origin: "", fetchImpl: fetch, nowMs: () => Date.parse(AT),
    binding: {
      fetch: async (request: Request) => {
        const path = new URL(request.url).pathname.replace("/api/v1/internal/", "");
        asked.push([path, await request.json()]);
        return Response.json({ data: path === "code-runs/lost" ? answer : {} });
      },
    },
  }, undefined, publish ? bucket(publish.held) : undefined);
  const go = (path: "active" | "cancel") => runtime.fetch(new Request(`https://code-session/${path}`, {
    method: path === "cancel" ? "POST" : "GET", headers: { "x-push-act-as": USER, "x-code-session": id },
  }));
  const error = async () => (await store.eventsAfter(id, 0)).filter((event) => event.kind === "error").at(-1)?.payload;
  const calls = () => asked.filter(([path]) => path.startsWith("code-runs"));
  return { id, go, error, calls };
};

test("a runner that is gone: core is asked, and the text says what core decided", async () => {
  for (const [answer, message] of [
    [{ free: true, changes: false }, FREE], [{ free: false, changes: false }, SHORT], [{ free: false, changes: true }, CHANGES],
  ] as const) {
    const { id, go, error, calls } = await world(answer);
    assert.equal((await go("active")).status, 409);
    assert.deepEqual(calls(), [["code-runs/lost", { sessionId: id, stopped: false }]]);
    assert.deepEqual([(await error())?.code, (await error())?.message], ["RUN_LOST", message]);
  }
});

test("saved changes count only when they can still be opened", async () => {
  for (const held of [true, false]) {
    const { go, calls } = await world({ free: !held, changes: held }, { status: "PENDING", held });
    await go("active");
    assert.deepEqual(calls()[0], [`code-runs/${RUN}/changes`, { ready: held }]);
  }
  const discarded = await world({ free: true, changes: false }, { status: "DISCARDED", held: false });
  await discarded.go("active");
  assert.equal(discarded.calls().length, 1);
});

test("a stop with no runner is told to core as a stop, and nothing reads as lost", async () => {
  const { id, go, error, calls } = await world({ free: false, changes: false });
  assert.equal((await go("cancel")).status, 202);
  assert.deepEqual(calls(), [["code-runs/lost", { sessionId: id, stopped: true }]]);
  assert.equal(await error(), undefined);
});
