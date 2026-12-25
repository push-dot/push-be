import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { runContentCheck, runPathTest } from "../scripts/staging-path-test.ts";
import type { Db, Options, Shape } from "../scripts/staging-path-test.ts";

const ORIGIN = "https://staging.example";
const shapes: Array<Shape> = JSON.parse(readFileSync(new URL("../scripts/path-shapes.json", import.meta.url), "utf8"));
const requests = shapes.flatMap((shape) => shape.requests);
const question = "안녕하세요. 한 문장으로 답해 주세요.";

type Tree = { [key: string]: Tree | Array<Tree> | string };
const isTree = (value: unknown): value is Tree => typeof value === "object";

const set = (target: Tree, path: string) => {
  const keys = path.split(".");
  let at = target;
  keys.forEach((key, index) => {
    at[key] ??= index === keys.length - 1 ? `value-${key}` : (keys[index + 1] === "0" ? [] : {});
    const next = at[key];
    if (isTree(next)) {at = next;}
  });
};

type Change = (name: string, response: Response) => Response | undefined;

/** Answers each request the way the shapes file expects it, unless `change` says otherwise. */
function madeUp(change: Change = () => undefined) {
  const calls: Array<{ line: string; headers: Headers; body: string }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/api/v1/", "") + url.search;
    const headers = new Headers(init?.headers);
    calls.push({ line: `${method} ${path}`, headers, body: String(init?.body ?? "") });
    if (url.hostname === "appleid.apple.com") {
      const good = Response.json({ keys: [{ kty: "RSA", alg: "RS256" }] });
      return change("apple keys", good) ?? good;
    }
    if (url.pathname === "/health") {return Response.json({ version: "abcdef1" });}
    if (path.startsWith("bots/push/stream?")) {return new Response(null, { status: 204 });}
    const request = requests.find((each) => each.method === method
      && new RegExp(`^${each.path.replaceAll("?", String.raw`\?`).replaceAll(/\{\w+\}/g, "[^/]+")}$`).test(path)
      && (each.auth !== false || !headers.has("authorization")) && (each.auth === false || headers.has("authorization")));
    assert.ok(request, `${method} ${path}`);
    let response: Response;
    if (request.stream) {
      response = new Response('id: 1\ndata: {"type":"token"}\n\nid: 2\ndata: {"type":"done"}\n\n');
    } else if (request.status === 204) {
      response = new Response(null, { status: 204 });
    } else {
      const json: Tree = {};
      for (const field of request.fields) {set(json, field);}
      if (request.code) {json.error = { code: request.code };}
      if (request.shows) {json.data = [{ user: { text: question }, assistant: { text: "answer" } }];}
      response = Response.json(json, { status: request.status });
    }
    return change(request.name, response) ?? response;
  };
  return { fetch: fakeFetch, calls };
}

function madeUpDb(left = 0) {
  const statements: Array<string> = [];
  const db: Db = async (text) => {
    statements.push(text.split(" ").slice(0, 3).join(" "));
    return text.startsWith("SELECT count") ? [{ n: left }] : [];
  };
  return { db, statements };
}

async function run(change?: Change, extra: Partial<Options> = {}, left = 0) {
  const made = madeUp(change);
  const database = madeUpDb(left);
  const lines: Array<string> = [];
  const green = await runPathTest({
    fetch: made.fetch, db: database.db, origin: ORIGIN, shapes, log: (line) => lines.push(line),
    // Before every `until` in the shapes file.
    now: () => Date.parse("2026-12-01T00:00:00Z"), ...extra,
  });
  return { green, lines, calls: made.calls, statements: database.statements };
}

const cleanedUp = (statements: Array<string>) =>
  assert.deepEqual(statements.slice(-2), ["DELETE FROM users", "SELECT count(*)::int AS"]);

test("all good: every request of every build runs, then the account goes", async () => {
  const { green, lines, calls, statements } = await run();
  assert.equal(green, true, lines.join("\n"));
  assert.equal(lines.length, requests.length + 1);
  assert.ok(lines.includes("ok   apple keys"));
  assert.deepEqual(statements, ["WITH u AS", "DELETE FROM users", "SELECT count(*)::int AS"]);
  assert.equal(calls.at(-1)?.line, "POST auth/logout");
  assert.equal(calls.filter((call) => call.line === "POST bots/push/messages/stream").length, 1);
  const refresh = calls.find((call) => call.line === "POST auth/refresh");
  assert.equal(refresh?.headers.has("x-client-app"), false);
  assert.equal(refresh?.headers.has("idempotency-key"), false);
  assert.equal(calls.at(-1)?.headers.get("authorization"), "Bearer value-accessToken");
  assert.ok(calls.some((call) => call.line === "DELETE materials/file/value-id"));
});

test("one wrong status is named and red", async () => {
  const { green, lines } = await run((name) => (name === "billing" ? new Response("{}", { status: 500 }) : undefined));
  assert.equal(green, false);
  assert.match(lines.filter((line) => line.startsWith("MISS")).join("\n"), /^MISS billing expected 200 got 500 \d+ms$/);
});

test("one missing field is named and red", async () => {
  const { green, lines } = await run((name) => (name === "bot access" ? Response.json({ data: {} }) : undefined));
  assert.equal(green, false);
  assert.match(lines.filter((line) => line.startsWith("MISS")).join("\n"), /^MISS bot access .* missing data\.status$/);
});

test("a refusal with another code is red", async () => {
  const { green, lines } = await run((name) =>
    (name === "code sessions" ? Response.json({ error: { code: "TERMS_REQUIRED" } }, { status: 403 }) : undefined));
  assert.equal(green, false);
  assert.match(lines.filter((line) => line.startsWith("MISS")).join("\n"), /^MISS code sessions .* missing error\.code=PLAN_REQUIRED$/);
});

const oldTerms = (calls: Array<{ body: string }>) =>
  calls.filter((call) => call.body.includes('"termsVersion":"1.2"')).length;

test("a request is not sent from its until day, Korean time, and one line says so", async () => {
  const before = await run(undefined, { now: () => Date.parse("2027-01-19T23:59:59+09:00") });
  assert.equal(oldTerms(before.calls), 1);
  const from = await run(undefined, { now: () => Date.parse("2027-01-20T00:00:00+09:00") });
  assert.equal(from.green, true, from.lines.join("\n"));
  assert.equal(oldTerms(from.calls), 0);
  assert.deepEqual(from.lines.filter((line) => line.includes("skipped")), ["skip terms (build 11) skipped"]);
});

test("a stream that ends without done reconnects after the last frame, then is red", async () => {
  const { green, lines, calls } = await run((name) =>
    (name === "chat" ? new Response('id: 7\ndata: {"type":"token"}\n\n') : undefined));
  assert.equal(green, false);
  assert.ok(calls.some((call) => call.line === "GET bots/push/stream?after=7"));
  assert.ok(lines.some((line) => line.startsWith("MISS chat ") && line.endsWith("missing done")));
});

test("the account goes also after a failure, and a rest is red", async () => {
  const failing = await run(() => { throw new Error("secret detail"); });
  assert.equal(failing.green, false);
  cleanedUp(failing.statements);
  assert.ok(!failing.lines.join("\n").includes("secret"));
  const rest = await run(undefined, {}, 1);
  assert.equal(rest.green, false);
  assert.ok(rest.lines.includes("MISS clean-up left an account"));
});

test("an origin that is not staging is refused before anything", async () => {
  const { green, calls, statements } = await run(undefined, { origin: "https://api.example" });
  assert.equal(green, false);
  assert.deepEqual([calls, statements], [[], []]);
});

test("another content on staging is refused, the same one passes", async () => {
  const other = await run(undefined, { expectTree: "tree-a", treeOf: () => "tree-b" });
  assert.equal(other.green, false);
  assert.ok(other.lines.includes("staging does not run this content"));
  assert.deepEqual(other.calls.map((call) => call.line), ["GET /health"]);
  const unknown = await run(undefined, { expectTree: "tree-a", treeOf: () => { throw new Error("unknown"); } });
  assert.equal(unknown.green, false);
  const same = await run(undefined, { expectTree: "tree-a", treeOf: () => "tree-a" });
  assert.equal(same.green, true, same.lines.join("\n"));
});

const named = (): Response => Response.json({ version: "abcdef1" });

const content = async (health: () => Response | Promise<Response>, tree = "tree-b", origin = ORIGIN) => {
  const lines: Array<string> = [];
  const asked: Array<string> = [];
  const green = await runContentCheck({
    fetch: async (input) => { asked.push(String(input)); return health(); }, origin, log: (line) => lines.push(line),
    expectTree: "tree-a", treeOf: () => tree,
    differing: (from, to) => [`${from} ${to}`, ...Array.from({ length: 30 }, (_, n) => `file-${n}`)],
  });
  return { green, said: lines.join("\n"), asked };
};

test("only the content: the same tree passes, another fails with the commit and the first 20 names", async () => {
  const same = await content(named, "tree-a");
  assert.deepEqual([same.green, same.said, same.asked], [true, "", [`${ORIGIN}/health`]]);
  const other = await content(named);
  assert.equal(other.green, false);
  assert.match(other.said, /staging runs abcdef1; 31 files differ/);
  assert.match(other.said, /^abcdef1 tree-a$/m);
  assert.match(other.said, /^file-18$/m);
  assert.doesNotMatch(other.said, /file-19/);
});

test("only the content: an unreadable /health fails", async () => {
  for (const health of [() => new Response("<html>"), () => Response.json({ version: "; rm" }), () => Promise.reject(new Error("down"))]) {
    const result = await content(health, "tree-a");
    assert.equal(result.green, false);
    assert.match(result.said, /\/health names no commit/);
  }
  const elsewhere = await content(named, "tree-a", "https://api.example");
  assert.deepEqual([elsewhere.green, elsewhere.asked], [false, []]);
});

test("over the time limit is red and still cleans up", async () => {
  const { green, lines, statements } = await run(undefined, {
    limitMs: 20, fetch: () => new Promise<Response>(() => {
      // Never answers, as a server that hangs.
    }),
  });
  assert.equal(green, false);
  assert.ok(lines.includes("MISS over the 0.02s limit"));
  cleanedUp(statements);
});

const appleAnswers = (answer: () => Response) => run((name) => (name === "apple keys" ? answer() : undefined));

test("an Apple key of another type, or no key, is red", async () => {
  for (const keys of [[{ kty: "EC", alg: "RS256" }], [{ kty: "RSA", alg: "RS256" }, { kty: "RSA", alg: "ES256" }], []]) {
    const { green, lines } = await appleAnswers(() => Response.json({ keys }));
    assert.equal(green, false);
    assert.ok(lines.includes("MISS apple keys: not all RSA RS256, or the list is empty"));
  }
});

test("Apple not answering, or answering with an error, is a note and not red", async () => {
  for (const answer of [() => new Response("", { status: 503 }), (): Response => { throw new DOMException("late", "TimeoutError"); }]) {
    const { green, lines } = await appleAnswers(answer);
    assert.equal(green, true, lines.join("\n"));
    assert.ok(lines.includes("note apple keys: Apple did not answer, not checked"));
  }
});
