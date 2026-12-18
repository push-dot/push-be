import assert from "node:assert/strict";
import { test } from "node:test";

import type { QueryResult } from "../src/db.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import type { Json } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const POSTING = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const APP = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SOURCE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const FILE = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const NOW = "2026-10-21T00:00:00.000Z";
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

type Call = { sql: string; params: Array<unknown> };

const env = (): CoreEnv => ({ APP_ENV: "production", MANAGED_AI: "1" });
const deps = (query: Deps["query"]): Deps => ({ query, now: () => new Date(NOW) });

const authed = (seen: Array<Call>, employer: boolean, extra: Deps["query"]): Deps["query"] => async (sql, params = []) => {
  seen.push({ sql, params });
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.startsWith("SELECT phone, contact_email")) {return { rows: [{ phone: "+821012345678", contact_email: "ada@push.app" }], rowCount: 1 };}
  if (sql.includes("access_tokens")) {
    return {
      rows: [{
        id: USER, display_name: "Ada", locale: "ko", plan: "FREE", subscription_status: "NONE",
        created_at: NOW, token_expires_at: "2099-01-01T00:00:00Z", is_employer: employer,
      }],
      rowCount: 1,
    };
  }
  if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {
    return { rows: [{ id: "11111111-1111-4111-8111-111111111111" }], rowCount: 1 };
  }
  if (sql.includes("idempotency_keys")) {return { rows: [], rowCount: 0 };}
  if (sql.includes("is_employer") && sql.includes("FROM users") && !sql.includes("access_tokens")) {
    return { rows: [{ is_employer: employer, display_name: "Ada" }], rowCount: 1 };
  }
  return extra(sql, params);
};

const empty: QueryResult = { rows: [], rowCount: 0 };

const post = (path: string, body: unknown, key: string): Request => new Request("https://core.example" + path, {
  method: "POST",
  headers: {
    authorization: "Bearer secret-token",
    "content-type": "application/json",
    "idempotency-key": key,
  },
  body: JSON.stringify(body),
});

test("apply snapshots an owned source and a member can stream that file", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(
    post(`/api/v1/postings/${POSTING}/apply`, { documentIds: [], sourceIds: [SOURCE] }, "44444444-4444-4444-8444-444444444446"),
    env(),
    deps(authed(seen, false, async (sql) => {
      if (sql.includes("job_postings") && sql.includes("closed_at IS NULL") && !sql.includes("INSERT")) {
        return { rows: [{ company: "Acme", title: "Backend", description: "Build", requirements: [], deadline: null }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO application_files")) {return { rows: [{ id: APP }], rowCount: 1 };}
      if (sql.startsWith("SELECT id FROM sources")) {return { rows: [{ id: SOURCE }], rowCount: 1 };}
      if (sql.includes("applications") && sql.includes("source_posting_id") && !sql.includes("INSERT")) {return empty;}
      if (sql.includes("FROM job_postings")) {
        return { rows: [{ company: "Acme", title: "Backend", description: "Build", requirements: [], deadline: null }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO ai_jobs")) {return { rows: [{ id: "00000000-0000-4000-8000-000000000099", queue: "q:ingest" }], rowCount: 1 };}
      return empty;
    })),
  );
  assert.equal(res.status, 201);
  // The file is copied from sources inside Postgres; its bytes never pass through the Worker.
  const copied = seen.find((call) => call.sql.includes("INSERT INTO application_files"));
  assert.ok(copied);
  assert.match(copied.sql, /JOIN sources s ON s\.id = r\.id::uuid AND s\.user_id = \$2/);
  assert.match(copied.sql, /s\.file_name.*s\.mime_type.*s\.size.*s\.page_count.*s\.path.*s\.object_key/s);
  assert.doesNotMatch(copied.sql, /s\.content/);
  assert.equal(copied.params.includes(JSON.stringify([SOURCE])), true);
  assert.equal(copied.params.includes(PDF), false);

  resetLimits();
  const streamSeen: Array<Call> = [];
  const files = new MemoryBucket();
  await files.put("sources/u/resume", PDF);
  const stream = await handle(
    new Request(`https://core.example/api/v1/postings/${POSTING}/applicants/${APP}/files/${FILE}`, {
      headers: { authorization: "Bearer secret-token" },
    }),
    { ...env(), FILES: files },
    deps(authed(streamSeen, true, async (sql) => {
      if (sql.includes("company_members")) {return { rows: [{ id: POSTING }], rowCount: 1 };}
      if (sql.includes("application_files")) {
        return { rows: [{ file_name: "resume.pdf", mime_type: "application/pdf", size: 4, object_key: "sources/u/resume" }], rowCount: 1 };
      }
      return empty;
    })),
  );
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get("content-type"), "application/octet-stream");
  assert.match(stream.headers.get("content-disposition") ?? "", /resume\.pdf/);
  assert.deepEqual(new Uint8Array(await stream.arrayBuffer()), PDF);

  resetLimits();
  const outsider = await handle(
    new Request(`https://core.example/api/v1/postings/${POSTING}/applicants/${APP}/files/${FILE}`, {
      headers: { authorization: "Bearer secret-token" },
    }),
    env(),
    deps(authed([], true, async () => empty)),
  );
  assert.equal(outsider.status, 404);
});

test("applicant list and detail add profile fields and document pages", async () => {
  resetLimits();
  const listSeen: Array<Call> = [];
  const listed = await handle(
    new Request(`https://core.example/api/v1/postings/${POSTING}/applicants`, {
      headers: { authorization: "Bearer secret-token" },
    }),
    env(),
    deps(authed(listSeen, true, async (sql) => {
      if (sql.includes("company_members")) {return { rows: [{ id: POSTING }], rowCount: 1 };}
      if (sql.includes("FROM applications")) {
        return {
          rows: [{
            id: APP, stage: "APPLIED", applied_at: NOW, display_name: "Bea", headline: "Backend",
            job_category: "dev", tenure_years: 4, avatar_key: "avatars/bea.png", is_new: true,
            documents: [{ title: "resume.pdf", pages: 2 }],
          }],
          rowCount: 1,
        };
      }
      return empty;
    })),
  );
  assert.equal(listed.status, 200);
  const listBody = await readJson(listed);
  assert.equal(at(listBody, "data", 0, "applicant", "jobCategory"), "dev");
  assert.equal(at(listBody, "data", 0, "applicant", "tenureYears"), 4);
  assert.equal(at(listBody, "data", 0, "applicant", "avatarUrl"), "/api/v1/uploads/images/avatars%2Fbea.png");
  assert.equal(at(listBody, "data", 0, "isNew"), true);
  assert.match(listSeen.find((call) => call.sql.includes("FROM applications a"))!.sql, /company_seen_at'\) IS NULL AS is_new/);
  assert.deepEqual(at(listBody, "data", 0, "documents"), [{ title: "resume.pdf", pages: 2 }]);

  resetLimits();
  const detailSeen: Array<Call> = [];
  const detail = await handle(
    new Request(`https://core.example/api/v1/postings/${POSTING}/applicants/${APP}`, {
      headers: { authorization: "Bearer secret-token" },
    }),
    env(),
    deps(authed(detailSeen, true, async (sql) => {
      if (sql.includes("company_members")) {return { rows: [{ id: POSTING }], rowCount: 1 };}
      if (sql.includes("application_snapshots")) {return { rows: [], rowCount: 0 };}
      if (sql.includes("FROM applications")) {
        return { rows: [{ id: APP, user_id: USER, revision: 1, job_id: "abababab-abab-4bab-8bab-abababababab", company: "Acme", title: "Backend", stage: "APPLIED", notes: "secret", applied_at: NOW, created_at: NOW, updated_at: NOW }], rowCount: 1 };
      }
      if (sql.includes("FROM users") && sql.includes("profiles")) {
        return {
          rows: [{
            display_name: "Bea", email: "bea@acme.com", headline: "Backend",
            careers: [{ company: "Acme" }], skills: ["Go"],
          }],
          rowCount: 1,
        };
      }
      return empty;
    })),
  );
  assert.equal(detail.status, 200);
  const detailBody = await readJson(detail);
  assert.equal(at(detailBody, "data", "application", "notes"), undefined);
  assert.deepEqual(at(detailBody, "data", "applicant"), {
    displayName: "Bea",
    email: "bea@acme.com",
    headline: "Backend",
    jobCategory: null,
    phone: null,
    tenureYears: null,
    careers: [{ company: "Acme" }],
    skills: ["Go"],
    hubProfileId: null,
    profileSource: "CURRENT",
    capturedAt: null,
  });
  const loaded = detailSeen.find((call) => call.sql.includes("applicant_snapshot") && call.sql.includes("FROM applications a"));
  assert.match(loaded!.sql, /applicant_snapshot/);
  const personSql = detailSeen.find((call) => call.sql.includes("FROM users") && call.sql.includes("profiles"));
  assert.match(personSql!.sql, /p\.job_category/);
  assert.match(personSql!.sql, /p\.tenure_years/);
});

test("applicant detail keeps the submitted profile after the live one changes", async () => {
  resetLimits();
  const detail = await handle(
    new Request(`https://core.example/api/v1/postings/${POSTING}/applicants/${APP}`, {
      headers: { authorization: "Bearer secret-token" },
    }),
    env(),
    deps(authed([], true, async (sql) => {
      if (sql.includes("company_members")) {return { rows: [{ id: POSTING }], rowCount: 1 };}
      if (sql.includes("application_snapshots")) {return { rows: [], rowCount: 0 };}
      if (sql.includes("FROM applications")) {
        return {
          rows: [{
            id: APP, user_id: USER, revision: 1, job_id: "abababab-abab-4bab-8bab-abababababab",
            company: "Acme", title: "Backend", stage: "APPLIED", applied_at: NOW, created_at: NOW, updated_at: NOW,
            applicant_snapshot: {
              headline: "제출한 한 줄", jobCategory: "dev", tenureYears: 4,
              careers: [{ company: "옛회사" }], skills: ["Go"], capturedAt: "2026-11-10T00:00:00Z",
            },
          }],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM users") && sql.includes("profiles")) {
        return {
          rows: [{
            display_name: "바뀐이름", email: "now@new.test", headline: "지금 한 줄",
            job_category: "design", tenure_years: 9, careers: [{ company: "새회사" }], skills: ["Rust"],
            hub_public: true,
          }],
          rowCount: 1,
        };
      }
      return empty;
    })),
  );
  assert.equal(detail.status, 200);
  const body = await readJson(detail);
  assert.equal(at(body, "data", "applicant", "displayName"), "바뀐이름");
  assert.equal(at(body, "data", "applicant", "email"), "now@new.test");
  assert.equal(at(body, "data", "applicant", "hubProfileId"), USER);
  assert.equal(at(body, "data", "applicant", "headline"), "제출한 한 줄");
  assert.equal(at(body, "data", "applicant", "jobCategory"), "dev");
  assert.equal(at(body, "data", "applicant", "tenureYears"), 4);
  assert.deepEqual(at(body, "data", "applicant", "careers"), [{ company: "옛회사" }]);
  assert.deepEqual(at(body, "data", "applicant", "skills"), ["Go"]);
  assert.equal(at(body, "data", "applicant", "profileSource"), "SUBMITTED");
  assert.equal(at(body, "data", "applicant", "capturedAt"), "2026-11-10T00:00:00Z");
});

// One typed boundary for response bodies in this test file.
async function readJson(res: Pick<Response, "json">): Promise<Json> {
  const body: Json = await res.json();
  return body;
}

// Walks a JSON path; undefined when any step is missing.
function at(value: Json | undefined, ...path: Array<string | number>): Json | undefined {
  let cur = value;
  for (const key of path) {
    if (cur === null || typeof cur !== "object") {return undefined;}
    cur = Array.isArray(cur) ? cur[Number(key)] : cur[key];
  }
  return cur;
}
