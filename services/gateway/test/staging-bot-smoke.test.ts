import assert from "node:assert/strict";
import { test } from "node:test";

import type { Db } from "../scripts/staging-account.ts";
import { frameType, parseSse, runSmoke, runStagingSmoke } from "../scripts/staging-bot-smoke.ts";

const ORIGIN = "https://staging.example";
const TOKEN = "smoke-token";

test("parseSse reads ids, event names and JSON frame types", () => {
  const frames = parseSse(
    ": keepalive\n\nid: 7\nevent: message\ndata: {\"type\":\"token\",\"token\":\"하나\"}\n\n" +
      "id: 8\ndata: {\"type\":\"done\"}\n\n",
  );
  assert.deepEqual(frames.map((frame) => frame.id), ["7", "8"]);
  assert.deepEqual(frames.map(frameType), ["token", "done"]);
});

test("smoke sends a message, sees a response, then cancels the active stream", async () => {
  const calls: Array<string> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push(`${method} ${new URL(url).pathname}`);
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${TOKEN}`);
    if (url.endsWith("/me/consents")) {return Response.json({ data: {} });}
    if (url.endsWith("/bots/push/messages/stream")) {
      return new Response(
        'id: 1\ndata: {"type":"token","token":"하나"}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    if (url.endsWith("/bots/push/stream/cancel")) {
      return Response.json({ data: { status: "CANCELLED", resumable: false } });
    }
    return new Response("{}", { status: 404 });
  };
  const result = await runSmoke({ fetch: fakeFetch, origin: ORIGIN, token: TOKEN, log: () => undefined });
  assert.deepEqual(result, { cancelled: true });
  assert.deepEqual(calls, [
    "PUT /api/v1/me/consents",
    "POST /api/v1/bots/push/messages/stream",
    "POST /api/v1/bots/push/stream/cancel",
  ]);
});

const alreadyDoneFetch: typeof fetch = async (input) => {
  const url = String(input);
  if (url.endsWith("/me/consents")) {return Response.json({ data: {} });}
  if (url.endsWith("/bots/push/messages/stream")) {
    return new Response('id: 1\ndata: {"type":"done"}\n\n', { status: 200 });
  }
  if (url.endsWith("/bots/push/stream/cancel")) {
    return Response.json({ error: { code: "CONFLICT" } }, { status: 409 });
  }
  if (url.includes("/bots/push/transcript")) {
    return Response.json({ data: { items: [{ status: "DONE" }] } });
  }
  return new Response("{}", { status: 404 });
};

const noFrameFetch: typeof fetch = async (input) => {
  const url = String(input);
  if (url.endsWith("/me/consents")) {return Response.json({ data: {} });}
  if (url.endsWith("/bots/push/messages/stream")) {
    return new Response(": keepalive\n\n", { status: 200 });
  }
  return new Response("{}", { status: 404 });
};

test("smoke accepts a stream that finished before cancel only when the transcript is done", async () => {
  const result = await runSmoke({
    fetch: alreadyDoneFetch,
    origin: ORIGIN,
    token: TOKEN,
    log: () => undefined,
  });
  assert.deepEqual(result, { cancelled: false });
});

test("smoke fails when the stream has no response frame", async () => {
  await assert.rejects(
    runSmoke({ fetch: noFrameFetch, origin: ORIGIN, token: TOKEN, log: () => undefined }),
    /no response frame/,
  );
});
/** A fake staging: `stream` answers the first bot message, `code` the signed Code check. */
async function staging({ stream = 'id: 1\ndata: {"type":"done"}\n\n', code = 201, codeError = "", left = 0, again = "" } = {}) {
  const calls: Array<string> = [];
  const statements: Array<{ text: string; params: Array<unknown> }> = [];
  const lines: Array<string> = [];
  const db: Db = async (text, params) => {
    statements.push({ text, params });
    return text.startsWith("SELECT count") ? [{ n: left }] : [];
  };
  const fakeFetch: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/api/v1/", "");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "legal") {return Response.json({ data: { version: "1.4" } });}
    if (path === "internal/code/sessions") {
      return Response.json(codeError ? { error: { code: codeError } } : { data: { id: "session" } }, { status: code });
    }
    if (path === "bots/push/messages/stream") {return new Response(stream);}
    if (path === "bots/push/stream") {
      return again ? new Response(again) : new Response(null, { status: 204 });
    }
    if (path === "bots/push/stream/cancel") {return Response.json({ data: { status: "CANCELLED" } });}
    if (path === "bots/push/transcript") {return Response.json({ data: [{ status: "DONE" }] });}
    return Response.json({ data: {} });
  };
  const green = await runStagingSmoke({
    fetch: fakeFetch, db, origin: ORIGIN, log: (line) => lines.push(line), internal: true, bot: true, codeSecret: "secret",
  });
  return { green, calls, statements, said: lines.join("\n") };
}

const deletedItsOwn = (statements: Array<{ text: string; params: Array<unknown> }>) => {
  const [made, deleted] = statements;
  assert.match(String(made?.params[1]), /^bot-smoke-/);
  assert.equal(made?.params[7], "PRO");
  assert.match(deleted?.text ?? "", /^DELETE FROM users .*LIKE 'bot-smoke-%'/);
  assert.deepEqual(deleted?.params, [made?.params[1]]);
};

test("one account does the three checks and goes", async () => {
  const { green, calls, statements, said } = await staging();
  assert.equal(green, true, said);
  assert.deepEqual(calls, [
    "GET legal", "PUT me/consents/terms", "PUT me/consents", "POST internal/code/sessions",
    "POST bots/push/messages/stream", "PUT me/consents", "POST bots/push/messages/stream", "POST bots/push/stream/cancel",
  ]);
  deletedItsOwn(statements);
});

test("a credit error fails the run and the account still goes", async () => {
  const { green, said, statements } = await staging({ stream: 'data: {"type":"error","cause":"credit"}\n\n' });
  assert.equal(green, false);
  assert.match(said, /provider credit failure/);
  deletedItsOwn(statements);
});

test("each other stream failure is named; a failed Code check or a rest is red", async () => {
  for (const [stream, expected] of [
    ['data: {"type":"error","code":"PROVIDER_ERROR"}\n\n', /PROVIDER_ERROR in stream/],
    ['data: {"type":"error"}\n\n', /error frame in stream/],
    ['data: {"type":"cancelled"}\n\n', /without done/],
  ] as const) {
    const result = await staging({ stream });
    assert.equal(result.green, false);
    assert.match(result.said, expected);
    deletedItsOwn(result.statements);
  }
  const code = await staging({ code: 403 });
  assert.match(code.said, /internal code session check failed: HTTP 403/);
  deletedItsOwn(code.statements);
  assert.equal((await staging({ left: 1 })).green, false);
});

test("closed Code machines are the normal answer, any other refusal is red", async () => {
  const closed = await staging({ code: 403, codeError: "CODE_MACHINES_OFF" });
  assert.equal(closed.green, true, closed.said);
  assert.match(closed.said, /machines are closed/);
  assert.equal((await staging({ code: 403, codeError: "CODE_UNAVAILABLE" })).green, false);
  assert.equal((await staging({ code: 500, codeError: "CODE_MACHINES_OFF" })).green, false);
});

test("a stream closed without done is read again, and a DONE turn counts", async () => {
  const later = await staging({ stream: 'id: 1\ndata: {"type":"token"}\n\n', again: 'data: {"type":"done"}\n\n' });
  assert.ok(later.calls.includes("GET bots/push/stream"));
  const closed = await staging({ stream: 'id: 1\ndata: {"type":"token"}\n\n' });
  assert.equal(closed.green, true, closed.said);
});

test("a database error is not printed", async () => {
  const lines: Array<string> = [];
  const green = await runStagingSmoke({
    fetch: async () => new Response(), origin: ORIGIN, log: (line) => lines.push(line), internal: false, bot: true, codeSecret: "",
    db: async () => { throw new Error("postgres://user:pass@host"); },
  });
  assert.equal(green, false);
  assert.deepEqual(lines, ["MISS the account could not be made", "MISS clean-up failed"]);
});
