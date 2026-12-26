import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { PLACE_ATTACHMENTS, promptWithAttachments } from "../src/agent-files.ts";
import { ATTACHMENT_MAX_BYTES, classify, storeUpload, sweepAttachments, workspaceName } from "../src/attachments.ts";
import { attachmentKey } from "../src/blobs.ts";
import { handle } from "../src/handler.ts";
import type { CodeDeps } from "../src/handler.ts";
import { isJsonObject } from "../src/http.ts";
import type { JsonObject } from "../src/http.ts";
import { MemoryNonceStore } from "../src/nonce.ts";
import { localHost, SessionRuntime } from "../src/session.ts";
import { MemoryStore } from "../src/store.ts";
import { MemoryBucket } from "./memory-bucket.ts";
import { MockRunner } from "./mock-runner.ts";
import { NOW, SECRET, USER, signedRequest } from "./sign.ts";

const OTHER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PNG = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 73, 72, 68, 82]);
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n");

const READABLE_PDF: JsonObject = { readable: true, scannedPage: false, residentNumber: false, text: null };

/** core-api's answer about a PDF; null: it does not answer. */
function app(withBucket = true, pdf: JsonObject | null = READABLE_PDF) {
  const bucket = withBucket ? new MemoryBucket() : undefined;
  const store = new MemoryStore();
  const runner = new MockRunner();
  const runtime = new SessionRuntime(store, runner, () => NOW, { secret: "", origin: "", fetchImpl: fetch, nowMs: () => NOW.getTime() }, undefined, bucket);
  const deps: CodeDeps = { store, termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }), keyStateOf: async () => null, host: localHost(runtime), now: () => NOW, nowMs: () => NOW.getTime(), nonces: new MemoryNonceStore(), bucket,
    tools: { secret: "test", origin: "", fetchImpl: fetch, nowMs: () => NOW.getTime(), binding: { fetch: async () => (pdf ? Response.json({ data: pdf }) : new Response("", { status: 502 })) } } };
  return { store, runner, bucket, call: (request: Request) => handle(request, { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" }, deps) };
}

/** A multipart body built the way a client sends it, with its boundary. */
async function multipart(bytes: Uint8Array, name: string, type: string): Promise<{ body: Uint8Array; contentType: string }> {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(bytes)], name, { type }));
  const request = new Request("https://x.test", { method: "POST", body: form });
  return { body: new Uint8Array(await request.arrayBuffer()), contentType: request.headers.get("content-type") ?? "" };
}

async function upload(api: ReturnType<typeof app>, bytes: Uint8Array, name: string, type: string, userId = USER): Promise<Response> {
  const form = await multipart(bytes, name, type);
  return api.call(await signedRequest("POST", "/api/v1/code/attachments", form.body, { contentType: form.contentType, userId }));
}

async function dataOf(res: Response): Promise<JsonObject> {
  const json: unknown = await res.json();
  assert.ok(isJsonObject(json));
  const inner = json.data ?? json.error;
  assert.ok(isJsonObject(inner));
  return inner;
}

async function uploadedId(api: ReturnType<typeof app>, bytes: Uint8Array, name: string, type: string, userId = USER): Promise<string> {
  const res = await upload(api, bytes, name, type, userId);
  assert.equal(res.status, 201);
  return String((await dataOf(res)).id);
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) {return;}
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  throw new Error("timed out");
}

test("classify trusts the bytes, not the declared type", () => {
  assert.deepEqual(classify(PNG, "text/plain"), { kind: "image", mediaType: "image/png" });
  assert.deepEqual(classify(new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]), ""), { kind: "image", mediaType: "image/jpeg" });
  assert.deepEqual(classify(PDF, "image/png"), { kind: "pdf", mediaType: "application/pdf" });
  assert.deepEqual(classify(new TextEncoder().encode("const a = 1;\n"), "application/typescript"), { kind: "text", mediaType: "application/typescript" });
  assert.deepEqual(classify(new TextEncoder().encode("# 제목\n"), "image/png"), { kind: "text", mediaType: "text/plain" });
  assert.equal(classify(new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0, 0]), "application/zip"), null);
  assert.equal(classify(new Uint8Array([0xC3, 0x28]), "text/plain"), null);
});

test("workspace names are flat, ASCII, and numbered", () => {
  assert.equal(workspaceName("화면 캡처.png", 0), "1-_.png");
  assert.equal(workspaceName("../../etc/passwd", 1), "2-_.._etc_passwd");
  assert.equal(workspaceName(".env", 2), "3-env");
});

test("an upload stores the file and returns its id and type", async () => {
  const api = app();
  const res = await upload(api, PNG, "screen.png", "image/png");
  assert.equal(res.status, 201);
  const body = await dataOf(res);
  assert.equal(body.name, "screen.png");
  assert.equal(body.mediaType, "image/png");
  assert.equal(body.kind, "image");
  assert.equal(body.sizeBytes, PNG.byteLength);
  assert.equal(typeof body.id, "string");
  assert.deepEqual(Object.keys(body).sort(), ["createdAt", "id", "kind", "maskedKinds", "mediaType", "name", "originalRemovedReason", "sizeBytes"]);
});

test("an upload rejects binary it does not know, JSON bodies, empty files, and files over 10 MiB", async () => {
  const api = app();
  const zip = await upload(api, new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0, 1, 2]), "a.zip", "application/zip");
  assert.equal(zip.status, 415);
  const json = await api.call(await signedRequest("POST", "/api/v1/code/attachments", JSON.stringify({ file: "x" })));
  assert.equal(json.status, 415);
  const empty = await upload(api, new Uint8Array(), "empty.txt", "text/plain");
  assert.equal(empty.status, 400);
  const big = await upload(api, new Uint8Array(ATTACHMENT_MAX_BYTES + 1).fill(0x61), "big.txt", "text/plain");
  assert.equal(big.status, 413);
});

test("a message hands its attachments to the runner, and the session shows them on the message", async () => {
  const api = app();
  const image = await uploadedId(api, PNG, "screen.png", "image/png");
  const doc = await uploadedId(api, PDF, "spec.pdf", "application/pdf");
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "With files" })));
  const id = String((await dataOf(created)).id);
  const res = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${id}/messages/stream`, JSON.stringify({ text: "look at these", attachments: [image, doc] })));
  assert.equal(res.status, 200);
  await res.text();
  const seen = api.runner.seen.at(-1);
  assert.deepEqual(seen?.attachments?.map((file) => [file.name, file.kind, file.content.byteLength]), [["screen.png", "image", PNG.byteLength], ["spec.pdf", "pdf", PDF.byteLength]]);
  const detail = await dataOf(await api.call(await signedRequest("GET", `/api/v1/code/sessions/${id}`, "")));
  assert.ok(Array.isArray(detail.messages));
  const user = detail.messages.find((message) => isJsonObject(message) && message.role === "user");
  assert.ok(isJsonObject(user));
  assert.ok(Array.isArray(user.attachments));
  assert.deepEqual(user.attachments.map((item) => (isJsonObject(item) ? item.name : null)), ["screen.png", "spec.pdf"]);

  const again = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${id}/messages/stream`, JSON.stringify({ text: "again", attachments: [image] })));
  assert.equal(again.status, 400);
});

test("session create starts the first run with its attachments", async () => {
  const api = app();
  const file = await uploadedId(api, new TextEncoder().encode("hello\n"), "notes.md", "text/markdown");
  const res = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Files", text: "read the notes", attachments: [file] })));
  assert.equal(res.status, 201);
  await until(async () => api.runner.seen.length > 0);
  assert.deepEqual(api.runner.seen[0]?.attachments?.map((item) => item.mediaType), ["text/markdown"]);
  const noText = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Files", attachments: [file] })));
  assert.equal(noText.status, 400);
});

test("attachments must be the caller's, well formed, and at most ten", async () => {
  const api = app();
  const theirs = await uploadedId(api, PNG, "theirs.png", "image/png", OTHER);
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Checks" })));
  const id = String((await dataOf(created)).id);
  const send = async (attachments: unknown): Promise<Response> =>
    api.call(await signedRequest("POST", `/api/v1/code/sessions/${id}/messages/stream`, JSON.stringify({ text: "go", attachments })));
  assert.equal((await send([theirs])).status, 400);
  assert.equal((await send("nope")).status, 400);
  assert.equal((await send(["not-a-uuid"])).status, 400);
  assert.equal((await send(Array.from({ length: 11 }, () => crypto.randomUUID()))).status, 400);
  assert.equal(api.runner.seen.length, 0);
});

test("the prompt names each file and how to open it", () => {
  assert.equal(promptWithAttachments("fix it", []), "fix it");
  const prompt = promptWithAttachments("fix it", [
    { name: "screen.png", mediaType: "image/png", kind: "image", path: ".push-attachments/1-screen.png" },
    { name: "a.ts", mediaType: "text/plain", kind: "text", path: ".push-attachments/2-a.ts" },
  ]);
  assert.match(prompt, /^fix it\n\nThe user attached these files/);
  assert.match(prompt, /- \.push-attachments\/1-screen\.png \(screen\.png, image\/png, image; open it with the read tool to see it\)/);
  assert.match(prompt, /- \.push-attachments\/2-a\.ts \(a\.ts, text\/plain, text file\)/);
});

test("the placement script writes the files and keeps them out of git", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "push-attach-"));
  try {
    assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: dir }).status, 0);
    const files = [{ name: "1-screen.png", body: Buffer.from(PNG).toString("base64") }, { name: "../escape", body: "eA==" }];
    for (let round = 0; round < 2; round += 1) {
      const out = spawnSync("node", ["-e", PLACE_ATTACHMENTS], { cwd: dir, input: JSON.stringify(files) });
      assert.equal(out.status, 0, String(out.stderr));
    }
    assert.deepEqual(readdirSync(path.join(dir, ".push-attachments")), ["1-screen.png"]);
    assert.deepEqual(new Uint8Array(readFileSync(path.join(dir, ".push-attachments", "1-screen.png"))), PNG);
    const exclude = readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8");
    assert.equal(exclude.split("\n").filter((line) => line === "/.push-attachments/").length, 1);
    const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: dir, encoding: "utf8" });
    assert.equal(status.stdout, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an upload puts the bytes in R2 under the owner and keeps only metadata in the store", async () => {
  const api = app();
  const id = await uploadedId(api, PNG, "screen.png", "image/png");
  const key = attachmentKey(USER, id);
  assert.equal(key, `attachments/${USER}/${id}`);
  assert.deepEqual(api.bucket?.objects.get(key), { bytes: PNG, contentType: "image/png" });
  const [row] = await api.store.findAttachments(USER, [id]);
  assert.equal(row?.objectKey, key);
  assert.equal(row && "content" in row, false);
});

test("an upload without the bucket is 503 and stores nothing", async () => {
  const api = app(false);
  const res = await upload(api, PNG, "screen.png", "image/png");
  assert.equal(res.status, 503);
  assert.deepEqual(await api.store.attachmentUsage(USER), { files: 0, bytes: 0 });
});

test("when the row cannot be written the R2 object is deleted again", async () => {
  const store = new MemoryStore();
  store.insertAttachment = () => Promise.reject(new Error("db down"));
  const bucket = new MemoryBucket();
  const form = await multipart(PNG, "screen.png", "image/png");
  await assert.rejects(storeUpload(store, bucket, USER, form.body, form.contentType, NOW, () => Promise.reject(new Error("no PDF")), null), /db down/);
  assert.equal(bucket.objects.size, 0);
  assert.equal(bucket.deleted.length, 1);
});

test("a message whose object is gone fails with ATTACHMENTS_UNAVAILABLE and the runner never starts", async () => {
  const api = app();
  const id = await uploadedId(api, PNG, "screen.png", "image/png");
  api.bucket?.objects.clear();
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Gone" })));
  const sid = String((await dataOf(created)).id);
  const res = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${sid}/messages/stream`, JSON.stringify({ text: "look", attachments: [id] })));
  const stream = await res.text();
  assert.match(stream, /"code":"ATTACHMENTS_UNAVAILABLE"/);
  assert.equal(api.runner.seen.length, 0);
  await until(async () => (await api.store.getSession(sid))?.status === "failed");
});

test("the sweep removes day-old unused uploads and deletes the R2 objects of every removed attachment", async () => {
  const api = app();
  const bucket = api.bucket ?? new MemoryBucket();
  const unused = await uploadedId(api, PNG, "old.png", "image/png");
  const used = await uploadedId(api, PDF, "spec.pdf", "application/pdf");
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Sweep" })));
  const sid = String((await dataOf(created)).id);
  await (await api.call(await signedRequest("POST", `/api/v1/code/sessions/${sid}/messages/stream`, JSON.stringify({ text: "go", attachments: [used] })))).text();

  assert.equal(await sweepAttachments(api.store, bucket, NOW), 0);
  assert.equal(bucket.objects.size, 2);

  const later = new Date(NOW.getTime() + 25 * 60 * 60_000);
  assert.equal(await sweepAttachments(api.store, bucket, later), 1);
  assert.deepEqual([...bucket.objects.keys()], [attachmentKey(USER, used)]);
  assert.deepEqual(bucket.deleted, [attachmentKey(USER, unused)]);
  assert.deepEqual(await api.store.pendingPurges(10, "9999"), []);
  assert.deepEqual((await api.store.findAttachments(USER, [unused, used])).map((item) => item.id), [used]);
});

test("a PDF with a scanned page or without readable text is refused and not stored", async () => {
  for (const [answer, reason] of [[{ ...READABLE_PDF, scannedPage: true }, "SCANNED_PAGE"], [{ ...READABLE_PDF, readable: false }, undefined]] as const) {
    const api = app(true, answer);
    const res = await upload(api, PDF, "scan.pdf", "application/pdf");
    assert.equal(res.status, 422);
    const error = await dataOf(res);
    assert.equal(error.code, "UNREADABLE_SOURCE");
    assert.deepEqual(error.details, reason ? { field: "file", textQuality: "UNREADABLE", reason } : { field: "file", textQuality: "UNREADABLE" });
    assert.equal(api.bucket?.objects.size, 0);
  }
});

test("a PDF that was not read whole is refused with its reason and not stored", async () => {
  const api = app(true, { ...READABLE_PDF, readable: false, notRead: "TOO_LONG" });
  const res = await upload(api, PDF, "long.pdf", "application/pdf");
  assert.equal(res.status, 422);
  const error = await dataOf(res);
  assert.deepEqual(error.details, { field: "file", textQuality: "UNREADABLE", reason: "TOO_LONG" });
  assert.ok(String(error.message).includes("나눠서"), String(error.message));
  assert.equal(api.bucket?.objects.size, 0);
});

test("a PDF that cannot be checked is 503 and not stored", async () => {
  const api = app(true, null);
  const res = await upload(api, PDF, "spec.pdf", "application/pdf");
  assert.equal(res.status, 503);
  assert.equal((await dataOf(res)).code, "TEMPORARILY_UNAVAILABLE");
  assert.equal(api.bucket?.objects.size, 0);
});

test("a PDF with a registration number is stored as its masked text", async () => {
  const text = "Kim, 900101-1******";
  const api = app(true, { ...READABLE_PDF, residentNumber: true, text });
  const res = await upload(api, PDF, "contract.PDF", "application/pdf");
  assert.equal(res.status, 201);
  const body = await dataOf(res);
  assert.deepEqual([body.name, body.mediaType, body.kind, body.sizeBytes], ["contract.txt", "text/plain", "text", text.length]);
  assert.equal(body.originalRemovedReason, "RESIDENT_NUMBER");
  assert.deepEqual([...(api.bucket?.objects.values() ?? [])], [{ bytes: new TextEncoder().encode(text), contentType: "text/plain" }]);
});

test("a PDF with a file inside is stored as its masked text", async () => {
  const text = "Kim, a plain cover letter";
  const api = app(true, { ...READABLE_PDF, holdsFiles: true, kinds: [], text });
  const body = await dataOf(await upload(api, PDF, "contract.pdf", "application/pdf"));
  assert.deepEqual([body.name, body.mediaType, body.originalRemovedReason, body.maskedKinds], ["contract.txt", "text/plain", "HOLDS_FILES", []]);
  assert.deepEqual([...(api.bucket?.objects.values() ?? [])], [{ bytes: new TextEncoder().encode(text), contentType: "text/plain" }]);
});

test("a registration number in a text file is masked; the file keeps its name and type", async () => {
  const api = app();
  const res = await upload(api, new TextEncoder().encode("# 계약\n900101-1234567\n"), "a.md", "text/markdown");
  const body = await dataOf(res);
  assert.deepEqual([body.name, body.mediaType, body.kind], ["a.md", "text/markdown", "text"]);
  assert.deepEqual([...(api.bucket?.objects.values() ?? [])].map((item) => new TextDecoder().decode(item.bytes)), ["# 계약\n900101-1******\n"]);
});

test("an upload that stops after the object is written is deleted by the sweep after 15 minutes", async () => {
  const store = new MemoryStore();
  const bucket = new MemoryBucket();
  // The process is gone: the row is never written and nothing is cleaned up.
  store.insertAttachment = () => Promise.reject(new Error("gone"));
  bucket.delete = () => Promise.reject(new Error("gone"));
  const form = await multipart(PNG, "screen.png", "image/png");
  await assert.rejects(storeUpload(store, bucket, USER, form.body, form.contentType, NOW, () => Promise.reject(new Error("no PDF")), null), /gone/);
  const later = new MemoryBucket();
  for (const [key, object] of bucket.objects) {later.objects.set(key, object);}
  assert.equal(later.objects.size, 1);
  assert.equal(await sweepAttachments(store, later, new Date(NOW.getTime() + 14 * 60_000)), 0);
  assert.equal(later.objects.size, 1);
  assert.equal(await sweepAttachments(store, later, new Date(NOW.getTime() + 16 * 60_000)), 1);
  assert.equal(later.objects.size, 0);
});

test("a stored upload leaves nothing queued and keeps its object", async () => {
  const api = app();
  const bucket = api.bucket ?? new MemoryBucket();
  await uploadedId(api, PNG, "screen.png", "image/png");
  assert.deepEqual(await api.store.pendingPurges(10, "9999"), []);
  assert.equal(await sweepAttachments(api.store, bucket, new Date(NOW.getTime() + 60 * 60_000)), 0);
  assert.equal(bucket.objects.size, 1);
});
