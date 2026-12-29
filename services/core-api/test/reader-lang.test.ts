import assert from "node:assert/strict";
import { test } from "node:test";

import type { Deps } from "../src/handler.ts";
import { dispatchCodeEvidence } from "../src/routes/code-evidence.ts";
import { listComments } from "../src/routes/posts-comments.ts";
import { createRequest } from "../src/routes/vault-requests.ts";
import type { Ctx } from "../src/types.ts";
import { ctxFor, USER } from "../test-support/recorder.ts";

const SESSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PUBLISH = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONV = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const BOT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const POST = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const COMMENT = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const JOB = "99999999-9999-4999-8999-999999999999";

const englishUser = (ctx: Ctx): Ctx => ({ ...ctx, user: { ...ctx.user, locale: "en" } });

test("an English account is asked to add the code project in English", async () => {
  const seen: Array<{ sql: string; params: Array<unknown> }> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("FROM code.code_sessions")) {
      return { rows: [{ title: "  ", conversation_id: CONV, bot_id: BOT }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const ctx = englishUser(ctxFor({ query, transaction: async (work) => work(query) }));
  ctx.request = new Request(`https://core.example/api/v1/internal/code-sessions/${SESSION}/published`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: USER, publishId: PUBLISH, repo: "acme/app", files: ["src/a.ts"], summary: "fixed login" }),
  });
  const res = await dispatchCodeEvidence(ctx, `/api/v1/internal/code-sessions/${SESSION}/published`);
  assert.equal(res?.status, 201);
  const evidence = seen.find((call) => call.sql.includes("INSERT INTO career_evidence"));
  assert.equal(evidence?.params[2], "Code project");
  assert.match(String(evidence?.params[3]), /Repository: acme\/app/);
  assert.match(String(evidence?.params[3]), /1 changed files: src\/a\.ts/);
  const approval = seen.find((call) => call.sql.includes("INSERT INTO approvals"));
  assert.equal(approval?.params[5], "Add this project to your career?");
  assert.deepEqual(JSON.parse(String(approval?.params[6])), [
    { id: "add", label: "Add" },
    { id: "edit", label: "Edit" },
    { id: "skip", label: "Don't add" },
  ]);
});

test("an English account sees vault options in English and keeps a written label", async () => {
  const seen: Array<{ sql: string; params: Array<unknown> }> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("FROM conversations")) {return { rows: [{ ok: 1 }], rowCount: 1 };}
    if (sql.includes("INSERT INTO approvals")) {return { rows: [{ id: "made" }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  };
  const ctx = englishUser(ctxFor({ query }));
  ctx.request = new Request("https://core.example/api/v1/vault/requests", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      conversationId: CONV,
      jobId: JOB,
      kind: "SECURE_INPUT",
      payload: { kind: "login", label: "Saramin login", site: { domain: "saramin.co.kr", name: "Saramin" }, mode: "persistent" },
    }),
  });
  const res = await createRequest(ctx);
  assert.equal(res.status, 201);
  const approval = seen.find((call) => call.sql.includes("INSERT INTO approvals"));
  assert.equal(approval?.params[6], "Saramin login");
  assert.deepEqual(JSON.parse(String(approval?.params[7])), [
    { id: "done", label: "Done" },
    { id: "canceled", label: "Cancel" },
  ]);
});

test("a deleted comment is named in the language of the request", async () => {
  const query: Deps["query"] = async (sql) => {
    if (sql.includes("FROM posts")) {return { rows: [{ id: POST }], rowCount: 1 };}
    if (sql.includes("FROM post_comments")) {
      return { rows: [{ id: COMMENT, body: "gone", created_at: "2026-01-02T00:00:00.000Z", deleted_at: "2026-01-03T00:00:00.000Z" }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const url = new URL(`https://core.example/api/v1/posts/${POST}/comments`);
  const ctx = ctxFor({ query });
  ctx.url = url;
  ctx.request = new Request(url, { headers: { "accept-language": "en" } });
  const res = await listComments(ctx, POST);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /This comment was deleted/);
});
