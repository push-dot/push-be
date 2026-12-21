import assert from "node:assert/strict";
import { test } from "node:test";

import { gateOf } from "../src/durable.ts";
import { BLOCKED_PATH, EGRESS_ALLOWLIST, gateRequest, reportBlocked } from "../src/egress.ts";
import { containerSandbox } from "../src/sandbox.ts";
import type { ContainerLike } from "../src/sandbox.ts";
import type { SessionNamespace } from "../src/types.ts";

function gate(upstream: Response = new Response("upstream", { status: 201 })) {
  const reported: Array<string> = [];
  const fetched: Array<{ request: Request; init?: RequestInit }> = [];
  const deps = {
    report: async (host: string) => { reported.push(host); },
    fetchImpl: async (request: Request, init?: RequestInit) => { fetched.push({ request, init }); return upstream; },
  };
  return { reported, fetched, deps };
}

test("every listed host is exact: no wildcard, no scheme, lowercase", () => {
  for (const host of EGRESS_ALLOWLIST) {assert.match(host, /^[a-z0-9]+([.-][a-z0-9]+)*\.[a-z]+$/, host);}
  assert.ok(EGRESS_ALLOWLIST.has("github.com") && EGRESS_ALLOWLIST.has("registry.npmjs.org") && EGRESS_ALLOWLIST.has("openrouter.ai"));
  assert.equal(EGRESS_ALLOWLIST.has("api.github.com"), false);
});

test("a listed host over https passes through untouched, as a stream, without a report", async () => {
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("x")); } });
  const upstream = new Response(body);
  const { reported, fetched, deps } = gate(upstream);
  const request = new Request("https://registry.npmjs.org/left-pad", { method: "POST", headers: { authorization: "Bearer t" }, body: "payload" });
  const res = await gateRequest(request, deps);
  assert.equal(res, upstream);
  assert.equal(res.body, body);
  assert.equal(fetched[0]?.request, request);
  assert.equal(request.bodyUsed, false);
  assert.deepEqual(reported, []);
});

test("a host that is not listed gets the 403 text and one report", async () => {
  const { reported, fetched, deps } = gate();
  for (const url of ["https://evil.example/x", "https://github.com.evil.example/", "https://api.github.com/user", "https://GitHub.com.:443/"]) {
    const res = await gateRequest(new Request(url), deps);
    assert.equal(res.status, 403, url);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
  }
  const res = await gateRequest(new Request("https://evil.example/x"), deps);
  assert.equal(await res.text(), "Push Code blocked network access to evil.example: this host is not on the allowlist.");
  assert.equal(fetched.length, 0);
  assert.equal(reported[0], "evil.example");
});

test("plain http is refused even for a listed host", async () => {
  const { reported, fetched, deps } = gate();
  const res = await gateRequest(new Request("http://github.com/x"), deps);
  assert.equal(res.status, 403);
  assert.equal(await res.text(), "Push Code blocked plain HTTP to github.com: only HTTPS is allowed.");
  assert.equal(fetched.length, 0);
  assert.deepEqual(reported, ["github.com"]);
});

test("metadata, private and loopback hosts are refused with exactly one report, and listed https hosts pass", async () => {
  for (const url of ["https://169.254.169.254/", "https://10.0.0.1/", "https://[::1]/", "http://openrouter.ai/"]) {
    const { reported, fetched, deps } = gate();
    const res = await gateRequest(new Request(url), deps);
    assert.equal(res.status, 403, url);
    assert.equal(reported.length, 1, url);
    assert.equal(fetched.length, 0, url);
  }
  for (const url of ["https://github.com/x", "https://openrouter.ai/api/v1/chat/completions"]) {
    const { reported, fetched, deps } = gate();
    const res = await gateRequest(new Request(url), deps);
    assert.equal(res.status, 201, url);
    assert.equal(fetched.length, 1, url);
    assert.deepEqual(reported, [], url);
  }
});

test("a redirect is not followed by the gate: the tool asks again and the next host is checked", async () => {
  const { fetched, deps } = gate();
  await gateRequest(new Request("https://github.com/a/b/archive.tar.gz"), deps);
  assert.equal(fetched[0]?.init?.redirect, "manual");
});

test("a failing report does not change the answer", async () => {
  const res = await gateRequest(new Request("https://evil.example/"), { report: async () => { throw new Error("down"); } });
  assert.equal(res.status, 403);
});

test("reportBlocked sends the host name only to the session's object", async () => {
  const seen: Array<{ name: string; request: Request }> = [];
  const namespace: SessionNamespace = {
    idFromName: (name) => ({ toString: () => name }),
    get: (id) => ({ fetch: async (request) => { seen.push({ name: id.toString(), request }); return new Response(null, { status: 202 }); } }),
  };
  await reportBlocked(namespace, "s-1", "evil.example");
  await reportBlocked(undefined, "s-1", "evil.example");
  await reportBlocked(namespace, "", "evil.example");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.name, "s-1");
  assert.equal(new URL(seen[0]?.request.url ?? "").pathname, BLOCKED_PATH);
  assert.deepEqual(await seen[0]?.request.json(), { host: "evil.example" });
});

function container(log: Array<string>): ContainerLike {
  return {
    running: false,
    images: { agent: "registry/agent:1" },
    start: (options) => { log.push(`start internet=${options.enableInternet}`); },
    setInactivityTimeout: async () => undefined,
    interceptOutboundHttps: async (addr) => { log.push(`https ${addr}`); },
    interceptAllOutboundHttp: async () => { log.push("http *"); },
    exec: async () => ({ stdout: null, exitCode: Promise.resolve(0), kill: () => undefined }),
  };
}
const stub = { fetch: async () => new Response() };
const why = { sessionId: "s-1", reason: "run" as const };

test("ready() with the gate: openrouter.ai first, then the catch-alls, all before start, with no internet", async () => {
  const log: Array<string> = [];
  const sandbox = containerSandbox(container(log), "standard-1", Date.now, () => stub, 600_000, stub);
  await sandbox.ready(new AbortController().signal, why);
  assert.deepEqual(log, ["https openrouter.ai", "https *", "http *", "start internet=false"]);
  assert.equal(sandbox.allowlist, true);
});

test("ready() without the gate is as before: internet on, no catch-all", async () => {
  const log: Array<string> = [];
  const sandbox = containerSandbox(container(log), "standard-1", Date.now, () => stub, 600_000);
  await sandbox.ready(new AbortController().signal, why);
  assert.deepEqual(log, ["https openrouter.ai", "start internet=true"]);
  assert.equal(sandbox.allowlist, false);
});

test("gateOf: on by default, needs the key proxy and the export, props carry the session id", () => {
  const props: Array<string> = [];
  const state = { waitUntil: () => undefined, exports: { EgressGate: (options: { props: { sessionId: string } }) => { props.push(options.props.sessionId); return stub; } } };
  assert.ok(gateOf(state, {}, "s-1"));
  assert.equal(gateOf(state, { CODE_EGRESS_ALLOWLIST: "0" }, "s-1"), undefined);
  assert.equal(gateOf(state, { CODE_EGRESS_ALLOWLIST: "0", CODE_KEY_PROXY: "0" }, "s-1"), undefined);
  assert.throws(() => gateOf(state, { CODE_KEY_PROXY: "0" }, "s-1"), /needs CODE_KEY_PROXY=1/);
  assert.throws(() => gateOf({ waitUntil: () => undefined }, {}, "s-1"), /EgressGate export is missing/);
  assert.ok(gateOf(state, { CODE_EGRESS_ALLOWLIST: "1", CODE_KEY_PROXY: "1" }, "s-1"));
  assert.deepEqual(props, ["s-1", "s-1"]);
});
