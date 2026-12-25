import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from '../src/handler.ts';
import type { Deps, FrontEnv } from '../src/handler.ts';
import { ownerOf } from "../src/routes/owner.ts";
import { sha256Hex } from "../src/http.ts";
import { MAX_BODY_BYTES, signInternal } from "../src/routes/proxy.ts";

const jsonOf = <T>(res: Response): Promise<T> => res.json();

const USER = "12345678-1234-5678-1234-567812345678";

const signed = async (method: string, path: string, h: Record<string, string>, secret = "secret", ts = String(Math.floor(Date.now() / 1000)), query = "", body = "") => {
  const headers = new Headers({
    ...h,
    "x-push-internal-ts": ts,
    "x-push-body-sha256": await sha256Hex(body),
    "x-push-internal-sig": await signInternal(secret, ts, method, path, query,
      h["x-push-act-as"] || "", h["x-push-company"] || "", h["x-push-approval"] || "", h["idempotency-key"] || "", await sha256Hex(body)),
  });
  if (body) {headers.set("content-length", String(new TextEncoder().encode(body).byteLength));}
  return Object.fromEntries(headers);
};

const headers = {
  authorization: "Bearer secret-token",
  "x-push-internal": "1",
  "x-push-internal-secret": "secret",
  "x-push-act-as": USER,
  "x-push-company": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "x-push-approval": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};

test("the gateway strips act-as headers and denies /internal", async () => {
  assert.equal(ownerOf("POST", "/internal/ai/jobs"), "deny");
  assert.equal(ownerOf("GET", "/internal"), "deny");
  resetLimits();
  const seen: Array<Request> = [];
  const binding = {
    fetch: async (request: Request) => {
      seen.push(request);
      return new Response('{"data":[]}', { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  const env = {
    DATABASE_URL: "postgres://example",
    CORE: binding,
    APP_ENV: "production",
    AI_ORIGIN: "https://ai.example.test",
    AI_SHARED_SECRET: "real",
  } as FrontEnv;
  const deps = {
    query: async () => [],
    now: () => new Date("2026-10-21T00:00:00.000Z"),
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Request(String(input), init));
      return new Response('{"data":[]}', { status: 200, headers: { "content-type": "application/json" } });
    },
  } as Deps;
  const core = await handle(new Request("https://push-be.example/api/v1/me/bookmarks", { headers }), env, deps);
  assert.equal(core.status, 200);
  assert.equal(seen[0].headers.get("x-push-internal"), null);
  assert.equal(seen[0].headers.get("x-push-internal-secret"), null);
  assert.equal(seen[0].headers.get("x-push-act-as"), null);
  assert.equal(seen[0].headers.get("x-push-company"), null);
  assert.equal(seen[0].headers.get("x-push-approval"), null);

  const python = await handle(new Request("https://push-be.example/api/v1/ai/generate", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: "{}",
  }), env, deps);
  assert.equal(python.status, 200);
  assert.equal(seen[1].headers.get("x-push-internal-secret"), null);
  assert.equal(seen[1].headers.get("x-push-act-as"), null);
  assert.equal(seen[1].headers.get("x-push-company"), null);
  assert.equal(seen[1].headers.get("x-push-approval"), null);

  const hidden = await handle(new Request("https://push-be.example/internal/ai/jobs", {
    method: "POST",
    headers,
    body: "{}",
  }), env, deps);
  assert.equal(hidden.status, 404);
  assert.equal(seen.length, 2);
});

test("the gateway forwards act-as headers to core only with a fresh internal signature", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = { CORE: binding, APP_ENV: "production", INTERNAL_API_SECRET: "secret" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const path = "/api/v1/me/bookmarks";
  const actAs = { "x-push-act-as": USER, "x-push-company": headers["x-push-company"] };
  const get = (h: Record<string, string>) => handle(new Request("https://push-be.example" + path, { headers: h }), env, deps);

  assert.equal((await get(await signed("GET", path, actAs))).status, 200);
  assert.equal(seen[0].headers.get("x-push-internal-secret"), "secret");
  assert.equal(seen[0].headers.get("x-push-act-as"), USER);
  assert.equal(seen[0].headers.get("x-push-company"), headers["x-push-company"]);
  assert.equal(seen[0].headers.get("x-push-internal-sig"), null);

  const refused = [
    { ...actAs, "x-push-internal-secret": "secret" },
    await signed("GET", path, actAs, "wrong"),
    await signed("GET", path, actAs, "secret", String(Math.floor(Date.now() / 1000) - 120)),
    { ...(await signed("GET", path, actAs)), "x-push-act-as": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    await signed("GET", "/api/v1/me/offers", actAs),
  ];
  for (const h of refused) {await get(h);}
  for (const request of seen.slice(1)) {
    assert.equal(request.headers.get("x-push-internal-secret"), null);
    assert.equal(request.headers.get("x-push-act-as"), null);
  }
});

test("the signature matches the AI worker's signer", async () => {
  // Same vector as services/ai/tests/test_core_client.py.
  assert.equal(await signInternal("secret", "1700000000", "post", "/api/v1/postings/p1/apply", "a=1", "u1", "c1", "a1", "k1", await sha256Hex("{}")),
    "caff7a1c238ec15cf3ef9242a857b2e381cd47b4f92eb08480a15aea0f0b58c4");
});

test("a signed call loses act-as when a header is added or changed after signing", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = { CORE: binding, APP_ENV: "production", INTERNAL_API_SECRET: "secret" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const path = "/api/v1/documents/d1/edits";
  const h = await signed("POST", path, { "x-push-act-as": USER, "idempotency-key": "k1" }, "secret", undefined, "", "{}");
  const post = (extra: Record<string, string>) => handle(new Request("https://push-be.example" + path, { method: "POST", headers: { ...h, ...extra }, body: "{}" }), env, deps);
  await post({});
  await post({ "x-push-approval": headers["x-push-approval"] });
  await post({ "x-push-company": headers["x-push-company"] });
  await post({ "idempotency-key": "k2" });
  await post({ "idempotency-key": "" });
  assert.equal(seen[0].headers.get("x-push-act-as"), USER);
  assert.equal(seen.length, 5);
  for (const request of seen.slice(1)) {
    assert.equal(request.headers.get("x-push-act-as"), null);
    assert.equal(request.headers.get("x-push-approval"), null);
    assert.equal(request.headers.get("x-push-company"), null);
    assert.equal(request.headers.get("x-push-internal-secret"), null);
  }
});

test("an unsigned or badly signed call never reads the body, however large", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = { CORE: binding, APP_ENV: "production", INTERNAL_API_SECRET: "secret" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const path = "/api/v1/documents/d1/edits";
  const h = await signed("POST", path, { "x-push-act-as": USER }, "secret", undefined, "", "{}");
  let pulls = 0;
  // Endless, so a gateway that buffered it to hash would pull until its cap.
  const endless = () => new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(64 << 10));
    },
  }, { highWaterMark: 0 });
  const post = (extra: Record<string, string>) => handle(new Request("https://push-be.example" + path, {
    method: "POST", headers: { ...h, ...extra }, body: endless(), duplex: "half",
  } as RequestInit), env, deps);
  const cases: Array<Record<string, string>> = [
    { "x-push-internal-sig": "abc" },
    { "x-push-internal-sig": "0".repeat(64) },
    { "x-push-body-sha256": "0".repeat(64) },
    { "content-length": String(MAX_BODY_BYTES + 1), "x-push-internal-sig": "0".repeat(64) },
  ];
  for (const extra of cases) {
    pulls = 0;
    await post(extra);
    assert.ok(pulls <= 2, `pulled ${pulls} chunks`);
  }
  assert.equal(seen.length, 3);
  for (const request of seen) {assert.equal(request.headers.get("x-push-act-as"), null);}
});

test("a validly signed body over 1 MiB is refused with 413 and never reaches core", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = { CORE: binding, APP_ENV: "production", INTERNAL_API_SECRET: "secret" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const path = "/api/v1/documents/d1/edits";
  const big = "x".repeat((1 << 20) + 1);
  const declared = await handle(new Request("https://push-be.example" + path, {
    method: "POST", headers: await signed("POST", path, { "x-push-act-as": USER }, "secret", undefined, "", big), body: big,
  }), env, deps);
  assert.equal(declared.status, 413);
  assert.equal((await jsonOf<{ error: { code: string } }>(declared)).error.code, "PAYLOAD_TOO_LARGE");
  // content-length understates the stream: the read still stops at the cap.
  const understated = await handle(new Request("https://push-be.example" + path, {
    method: "POST", headers: { ...(await signed("POST", path, { "x-push-act-as": USER }, "secret", undefined, "", big)), "content-length": "2" }, body: big,
  }), env, deps);
  assert.equal(understated.status, 413);
  // No content-length (chunked): signed, but treated as an ordinary call.
  const chunked = await handle(new Request("https://push-be.example" + path, {
    method: "POST",
    headers: { ...(await signed("POST", path, { "x-push-act-as": USER }, "secret", undefined, "", "{}")), "content-length": "" },
    body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("{}")); c.close(); } }),
    duplex: "half",
  } as RequestInit), env, deps);
  assert.equal(chunked.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.get("x-push-act-as"), null);
});

test("a signed call replayed with a different body or query loses act-as, and core still gets the body", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = { CORE: binding, APP_ENV: "production", INTERNAL_API_SECRET: "secret" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const path = "/api/v1/documents/d1/edits";
  const h = await signed("POST", path, { "x-push-act-as": USER }, "secret", undefined, "v=1", '{"a":1}');
  const post = (query: string, body: string) => handle(new Request(`https://push-be.example${path}${query}`, { method: "POST", headers: h, body }), env, deps);
  await post("?v=1", '{"a":1}');
  await post("?v=1", '{"a":2}');
  await post("?v=2", '{"a":1}');
  assert.equal(seen[0].headers.get("x-push-act-as"), USER);
  assert.equal(await seen[0].text(), '{"a":1}');
  assert.equal(seen[1].headers.get("x-push-act-as"), null);
  assert.equal(seen[2].headers.get("x-push-act-as"), null);
});

test("INTERNAL_ALLOWED_IPS limits signed calls to the listed CF-Connecting-IP", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = { CORE: binding, APP_ENV: "production", INTERNAL_API_SECRET: "secret", INTERNAL_ALLOWED_IPS: "203.0.113.7, 198.51.100.1" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const path = "/api/v1/me/bookmarks";
  const h = await signed("GET", path, { "x-push-act-as": USER });
  await handle(new Request("https://push-be.example" + path, { headers: { ...h, "cf-connecting-ip": "203.0.113.7" } }), env, deps);
  await handle(new Request("https://push-be.example" + path, { headers: { ...h, "cf-connecting-ip": "192.0.2.9" } }), env, deps);
  assert.equal(seen[0].headers.get("x-push-act-as"), USER);
  assert.equal(seen[1].headers.get("x-push-act-as"), null);
});

test("ai-done needs the internal signature and notifications/run is never public", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = { CORE: binding, APP_ENV: "production", INTERNAL_API_SECRET: "secret" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const path = "/api/v1/internal/notifications/ai-done";
  const post = (p: string, h: Record<string, string>) => handle(new Request("https://push-be.example" + p, { method: "POST", headers: { ...h, authorization: "Bearer job" }, body: "{}" }), env, deps);
  assert.equal((await post(path, {})).status, 401);
  assert.equal((await post(path, await signed("POST", path, { "x-push-act-as": USER }, "secret", undefined, "", "{}"))).status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.get("authorization"), "Bearer job");
  assert.equal((await post("/api/v1/internal/notifications/run", await signed("POST", "/api/v1/internal/notifications/run", {}, "secret", undefined, "", "{}"))).status, 404);
  assert.equal(seen.length, 1);
});

test("internal ingest reaches core only with the AI worker's signature", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = { CORE: binding, APP_ENV: "production", INTERNAL_API_SECRET: "secret" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const path = "/api/v1/internal/ingest";
  const post = (h: Record<string, string>) => handle(new Request("https://push-be.example" + path, { method: "POST", headers: h, body: "{}" }), env, deps);
  assert.equal((await post({ "x-push-act-as": USER })).status, 401);
  assert.equal((await post(await signed("POST", path, { "x-push-act-as": USER }, "wrong", undefined, "", "{}"))).status, 401);
  assert.equal(seen.length, 0);
  assert.equal((await post(await signed("POST", path, { "x-push-act-as": USER }, "secret", undefined, "", "{}"))).status, 200);
  assert.equal(seen[0].headers.get("x-push-act-as"), USER);
  assert.equal(seen[0].headers.get("x-push-internal-secret"), "secret");
  assert.equal(ownerOf("GET", path), "deny");
});

test("an approved AI apply reaches core with its approval card id", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = { CORE: binding, APP_ENV: "production", INTERNAL_API_SECRET: "secret" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const approval = headers["x-push-approval"];
  const path = "/api/v1/postings/p1/apply";
  const apply = async (secret: string) => new Request("https://push-be.example" + path, {
    method: "POST",
    headers: { ...(await signed("POST", path, { "x-push-act-as": USER, "x-push-approval": approval }, secret, undefined, "", "{}")), "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(ownerOf("POST", path), "core");
  assert.equal((await handle(await apply("secret"), env, deps)).status, 200);
  assert.equal(seen[0].headers.get("x-push-approval"), approval);
  await handle(await apply("wrong"), env, deps);
  assert.equal(seen[1].headers.get("x-push-approval"), null);
});

test("act-as-only core routes go to core", () => {
  assert.equal(ownerOf("POST", "/api/v1/documents/d1/edits"), "core");
  assert.equal(ownerOf("POST", "/api/v1/conversations/c1/resume-jobs"), "deny");
  assert.equal(ownerOf("GET", "/api/v1/conversations/c1/artifacts/05_final_resume.pdf"), "core");
  assert.equal(ownerOf("GET", "/api/v1/conversations/c1/artifacts"), "python");
});

const capture = () => {
  const seen: Array<Request> = [];
  const binding = {
    fetch: async (request: Request) => {
      seen.push(request);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  return { seen, binding };
};

const spoofed = {
  "x-push-ai-secret": "client-guess",
  "x-push-dispatch-secret": "client-guess",
  "x-push-user": USER,
};

test("client copies of any x-push header are dropped on every route", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = {
    CORE: binding,
    APP_ENV: "production",
    INTERNAL_API_SECRET: "secret",
    AI_ORIGIN: "https://ai.example.test",
    AI_SHARED_SECRET: "real",
  } as FrontEnv;
  const deps = {
    query: async () => [],
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Request(String(input), init));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
  } as Deps;
  await handle(new Request("https://push-be.example/api/v1/me/bookmarks", { headers: spoofed }), env, deps);
  await handle(new Request("https://push-be.example/api/v1/me/bookmarks", {
    headers: { ...spoofed, ...(await signed("GET", "/api/v1/me/bookmarks", { "x-push-act-as": USER })) },
  }), env, deps);
  await handle(new Request("https://push-be.example/api/v1/ai/generate", {
    method: "POST", headers: { ...spoofed, "content-type": "application/json" }, body: "{}",
  }), env, deps);
  assert.equal(seen.length, 3);
  for (const request of seen.slice(0, 2)) {
    for (const name of Object.keys(spoofed)) {assert.equal(request.headers.get(name), null, name);}
  }
  assert.equal(seen[1].headers.get("x-push-act-as"), USER);
  assert.equal(seen[2].headers.get("x-push-ai-secret"), "real");
  assert.equal(seen[2].headers.get("x-push-dispatch-secret"), null);
  assert.equal(seen[2].headers.get("x-push-user"), null);
});

test("AI_ORIGIN unset returns 500 and does not call a binding", async () => {
  resetLimits();
  let calls = 0;
  const binding = {
    fetch: async () => {
      calls += 1;
      return new Response("{}");
    },
  };
  const env = { CORE: binding, APP_ENV: "production" } as FrontEnv;
  const deps = {
    query: async () => [],
    fetch: async () => {
      calls += 1;
      return new Response("{}");
    },
  } as Deps;
  const res = await handle(new Request("https://push-be.example/api/v1/ai/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  }), env, deps);
  assert.equal(res.status, 500);
  assert.equal((await jsonOf<{ error: { code: string } }>(res)).error.code, "NOT_CONFIGURED");
  assert.equal(calls, 0);
});

const postBare = () => new Request("https://push-be.example/api/v1/ai/generate", {
  method: "POST", headers: { "content-type": "application/json", "x-push-ai-secret": "client-guess" }, body: "{}",
});

test("AI_ORIGIN replaces a client secret and refuses plain HTTP or a missing secret", async () => {
  resetLimits();
  const sent: Array<{ url: string; secret: string | null }> = [];
  const deps = {
    query: async () => [],
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), secret: new Headers(init?.headers).get("x-push-ai-secret") });
      return new Response("{}", { status: 202 });
    },
  } as Deps;
  const base = { APP_ENV: "production" };

  const ok = await handle(postBare(), { ...base, AI_ORIGIN: "https://ai.example.test", AI_SHARED_SECRET: "real" }, deps);
  assert.equal(ok.status, 202);
  assert.deepEqual(sent, [{ url: "https://ai.example.test/api/v1/ai/generate", secret: "real" }]);

  const noSecret = await handle(postBare(), { ...base, AI_ORIGIN: "https://ai.example.test" }, deps);
  assert.equal(noSecret.status, 500);
  const plain = await handle(postBare(), { ...base, AI_ORIGIN: "http://ai.example.test", AI_SHARED_SECRET: "real" }, deps);
  assert.equal(plain.status, 500);
  assert.equal(sent.length, 1);
});

test("a declared body over 20 MiB plus the multipart overhead is refused before it is read or forwarded", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = { CORE: binding, APP_ENV: "production" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const big = await handle(new Request("https://push-be.example/api/v1/sources", {
    method: "POST", headers: { "content-length": String(MAX_BODY_BYTES + 1) }, body: "x",
  }), env, deps);
  assert.equal(big.status, 413);
  assert.equal((await jsonOf<{ error: { code: string } }>(big)).error.code, "PAYLOAD_TOO_LARGE");
  const small = await handle(new Request("https://push-be.example/api/v1/sources", {
    method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}',
  }), env, deps);
  assert.equal(small.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(await seen[0].text(), '{"a":1}');
});

test("a chunked body over 20 MB is not forwarded", async () => {
  resetLimits();
  const MB = 1 << 20;
  let read = 0;
  const binding = {
    fetch: async (request: Request) => {
      for await (const chunk of request.body ?? []) {read += chunk.byteLength;}
      return new Response("{}", { status: 200 });
    },
  };
  const env = { CORE: binding, APP_ENV: "production" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const chunked = (megabytes: number) => {
    let sent = 0;
    return new Request("https://push-be.example/api/v1/sources", {
      method: "POST",
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent === megabytes) {return controller.close();}
          sent += 1;
          controller.enqueue(new Uint8Array(MB));
        },
      }),
      duplex: "half",
    } as RequestInit);
  };
  const big = await handle(chunked(21), env, deps);
  assert.equal(big.status, 413);
  assert.equal((await jsonOf<{ error: { code: string } }>(big)).error.code, "PAYLOAD_TOO_LARGE");
  assert.ok(read <= MAX_BODY_BYTES, `forwarded ${read} bytes`);
  read = 0;
  const fits = await handle(chunked(20), env, deps);
  assert.equal(fits.status, 200);
  assert.equal(read, 20 * MB);
});

test("a 20 MiB file in a multipart form passes the gateway", async () => {
  resetLimits();
  const { seen, binding } = capture();
  const env = { CORE: binding, APP_ENV: "production" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const form = new FormData();
  form.set("kind", "RESUME");
  form.set("file", new File([new Uint8Array(20 << 20)], "cv.pdf", { type: "application/pdf" }));
  const body = new Uint8Array(await new Response(form).arrayBuffer());
  assert.ok(body.byteLength > 20 << 20 && body.byteLength <= MAX_BODY_BYTES);
  const res = await handle(new Request("https://push-be.example/api/v1/sources", {
    method: "POST", headers: { "content-length": String(body.byteLength) }, body,
  }), env, deps);
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal((await seen[0].arrayBuffer()).byteLength, body.byteLength);
});

const postWith = (extra: Record<string, string>) => new Request("https://push-be.example/api/v1/ai/generate", {
  method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "6.6.6.6", ...extra }, body: "{}",
});

test("the AI proxy drops a client x-forwarded-for and passes only the edge cf-connecting-ip", async () => {
  resetLimits();
  const seen: Array<Headers> = [];
  const deps = {
    query: async () => [],
    fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return new Response("{}", { status: 202 });
    },
  } as Deps;
  const env = { APP_ENV: "production", AI_ORIGIN: "https://ai.example.test", AI_SHARED_SECRET: "real" } as FrontEnv;
  await handle(postWith({ "cf-connecting-ip": "203.0.113.7" }), env, deps);
  await handle(postWith({}), env, deps);
  assert.equal(seen[0].get("cf-connecting-ip"), "203.0.113.7");
  assert.equal(seen[0].get("x-forwarded-for"), null);
  assert.equal(seen[1].get("cf-connecting-ip"), null);
  assert.equal(seen[1].get("x-forwarded-for"), null);
});

test("Google's calendar notice passes without a sign-in: POST, no body, its x-goog headers", async () => {
  resetLimits();
  const seen: Array<Request> = [];
  const env = {
    CORE: { fetch: async (request: Request) => {seen.push(request); return new Response("{}");} },
    APP_ENV: "production",
  } as FrontEnv;
  const deps = { query: async () => [], now: () => new Date() } as Deps;
  const goog = { "x-goog-channel-id": "channel-1", "x-goog-channel-token": "token-1", "x-goog-resource-state": "exists" };
  const res = await handle(new Request("https://api.example/api/v1/integrations/google/calendar/webhook", { method: "POST", headers: goog }), env, deps);
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  for (const [name, value] of Object.entries(goog)) {assert.equal(seen[0]?.headers.get(name), value);}
  assert.equal(ownerOf("POST", "/api/v1/internal/calendar-watch/renew"), "deny");
});
