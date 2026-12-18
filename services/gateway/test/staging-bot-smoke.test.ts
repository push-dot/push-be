import assert from "node:assert/strict";
import { test } from "node:test";

import { frameType, parseSse, runSmoke } from "../scripts/staging-bot-smoke.ts";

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