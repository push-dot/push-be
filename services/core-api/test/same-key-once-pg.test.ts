// A key that runs again, because its answer was never kept, makes one row. On a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { uuid5Url } from "../src/http.ts";
import type { JsonObject } from "../src/json.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { checkResponse } from "../test-support/upload-check.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const SECRET = "followups-internal-secret";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const bucket = new MemoryBucket();
const ENV = { FILES: bucket, IMAGES: bucket, PICTURE_UPLOADS: "on", DISPATCH_ORIGIN: "http://dispatch.test", AI_ORIGIN: "http://ai.test" };

type Call = {
  user: Person;
  path: string;
  body: () => JsonObject | FormData;
  /** The main rows of this fixture. */
  count: () => Promise<number>;
  headers?: () => Promise<Record<string, string>>;
};

const send = async (call: Call, key: string, kicks: Array<string> = []) => db!.call(
  call.user, "POST", call.path, call.body(),
  { fetch: (async (input: Request | string | URL) => {
    if (String(input).endsWith("/check")) {return checkResponse();}
    kicks.push(String(input));
    return new Response("{}", { status: 200 });
  }) },
  { env: { ...ENV, INTERNAL_API_SECRET: SECRET }, realKeys: true, headers: { ...await call.headers?.(), "idempotency-key": key } });

// What a stop between the write and the answer leaves: the key pending, and old.
const loseAnswer = (user: Person, key: string) => db!.pg.query(
  "UPDATE idempotency_keys SET response_status = NULL, response_body = NULL, created_at = now() - interval '6 minutes' WHERE user_id = $1 AND key = $2",
  [user.id, key]);

const rows = async (sql: string, ...params: Array<unknown>): Promise<number> => Number((await db!.pg.query(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0].n);

const made = async (user: Person, path: string, body: unknown): Promise<string> => {
  const res = await db!.call(user, "POST", path, body, {}, { env: ENV });
  assert.ok(res.status < 300, `${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return String(res.data.id ?? res.data.documentId ?? res.data.key);
};

const person = () => db!.person("PRO");
const jobBody = { company: "회사", title: "백엔드", sourceKind: "TEXT", sourceText: "채용 공고 본문", language: "ko" };
const application = async (user: Person) => made(user, "/applications", { jobId: await made(user, "/jobs", jobBody) });
const form = (name: string, type: string, bytes: Uint8Array) => () => {
  const data = new FormData();
  data.set("kind", "RESUME");
  data.set("file", new File([new Uint8Array(bytes)], name, { type }));
  return data;
};
const PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
const later = () => new Date(Date.now() + 86_400_000).toISOString();

const source = async (user: Person): Promise<string> => {
  const res = await db!.call(user, "POST", "/sources", form("cv.md", "text/markdown", new TextEncoder().encode("# 이력\n- 백엔드 3년, 결제 서버를 만들고 운영했어요"))(), {}, { env: ENV });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return String(res.data.id);
};

const employer = () => db!.employer("같은 키 회사", `same-${randomUUID()}@key.test`);

const offer = async () => {
  const sender = await employer();
  const user = await person();
  const id = randomUUID();
  await db!.pg.query("INSERT INTO offers (id, sender_id, profile_user_id, message, status, company_id) VALUES ($1, $2, $3, 'join', 'ACCEPTED', $4)", [id, sender.id, user.id, sender.companyId]);
  return { user, sender, id };
};

const graphPlan = async (user: Person, state = "IN_PROGRESS"): Promise<string> => {
  const id = randomUUID();
  await db!.pg.query(
    "INSERT INTO project_blueprints (id, user_id, title, source, state, access_path, repo_full_name, repo_default_branch) VALUES ($1, $2, 'Plan', 'GRAPH', $3, 'BYOK', 'ada/proj', 'main')",
    [id, user.id, state]);
  return id;
};

// A plan from a gap analysis, the other kind than a graph plan.
const gapPlan = async (user: Person) => {
  const jobId = await made(user, "/jobs", jobBody);
  const applicationId = await made(user, "/applications", { jobId });
  const [gap, id] = [randomUUID(), randomUUID()];
  await db!.pg.query("INSERT INTO gap_analyses (id, user_id, application_id, job_id, job_revision, method) VALUES ($1, $2, $3, $4, 1, 'm')", [gap, user.id, applicationId, jobId]);
  await db!.pg.query("INSERT INTO project_blueprints (id, user_id, application_id, gap_analysis_id, title, state) VALUES ($1, $2, $3, $4, 'Plan', 'SELECTED')", [id, user.id, applicationId, gap]);
  return { id, applicationId };
};

const plain = (path: string, body: JsonObject, table: string, column = "user_id") => async (): Promise<Call> => {
  const user = await person();
  return { user, path, body: () => body, count: () => rows(`${table} WHERE ${column} = $1`, user.id) };
};

const followup = async (): Promise<Call> => {
  const user = await person();
  const bot = await uuid5Url(`push:bot:${user.id}`);
  await db!.pg.query("INSERT INTO bots (id, user_id, kind, display_name) VALUES ($1, $2, 'push', 'Push Bot')", [bot, user.id]);
  const args = { at: new Date(Date.now() + 3_600_000).toISOString(), note: "확인" };
  const card = randomUUID();
  await db!.pg.query(
    "INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, option_id, tool_name, tool_args) "
    + "VALUES ($1::uuid, $2::uuid, 'TOOL_ACTION', gen_random_uuid(), 'h', 'APPROVED', 'approve', 'propose_followup', $3::jsonb)",
    [card, user.id, JSON.stringify(args)]);
  return {
    user, path: `/internal/bots/${bot}/followups`, body: () => args,
    count: () => rows("bot_wakeups WHERE user_id = $1", user.id),
    headers: async () => {
      // A card is spent on the key that used it, so the other key of the test needs it back.
      await db!.pg.query("UPDATE approvals SET consumed_at = NULL, consumed_key = NULL WHERE id = $1", [card]);
      return { "x-push-internal-secret": SECRET, "x-push-act-as": user.id, "x-push-approval": card };
    },
  };
};

const comment = async (): Promise<Call & { told: () => Promise<number> }> => {
  const owner = await person();
  const user = await person();
  const post = await made(owner, "/posts", { category: "dev", title: "글", body: "본문" });
  return {
    user, path: `/posts/${post}/comments`, body: () => ({ body: "댓글" }),
    count: () => rows("post_comments WHERE user_id = $1", user.id),
    told: () => rows("notifications WHERE user_id = $1", owner.id),
  };
};

const offerMessage = async (): Promise<Call & { told: () => Promise<number> }> => {
  const { user, sender, id } = await offer();
  return {
    user, path: `/me/offers/${id}/messages`, body: () => ({ body: "안녕하세요" }),
    count: () => rows("offer_messages WHERE sender_id = $1", user.id),
    told: () => rows("notifications WHERE user_id = $1", sender.id),
  };
};

const cases = {
  followup,
  comment,
  "offer message": offerMessage,
  "posting": async () => {
    const user = await employer();
    return {
      user, path: "/postings",
      body: () => ({ title: "백엔드", jobCategory: "dev", careerMin: 0, location: "Seoul", employmentType: "full_time", description: "d", status: "DRAFT" }),
      count: () => rows("job_postings WHERE company_id = $1", user.companyId),
    };
  },
  "post": plain("/posts", { category: "dev", title: "글", body: "본문" }, "posts"),
  "application": async () => {
    const user = await person();
    const jobId = await made(user, "/jobs", jobBody);
    return { user, path: "/applications", body: () => ({ jobId }), count: () => rows("applications WHERE user_id = $1", user.id) };
  },
  "application import": async () => {
    const user = await person();
    const jobId = await made(user, "/jobs", jobBody);
    return {
      user, path: "/applications/import", body: () => ({ jobId, stage: "APPLIED", appliedAt: "2026-10-01T00:00:00Z", confirmed: true }),
      count: () => rows("applications WHERE user_id = $1", user.id),
    };
  },
  "document": plain("/documents", { title: "이력서", kind: "RESUME", template: "SIMPLE", language: "ko" }, "documents"),
  "document from a file": async () => {
    const user = await person();
    const id = await source(user);
    return { user, path: `/documents/${id}/profile`, body: () => ({}), count: () => rows("documents WHERE user_id = $1", user.id) };
  },
  "source": async () => {
    const user = await person();
    return { user, path: "/sources", body: form("a.md", "text/markdown", new TextEncoder().encode("경력 기술")), count: () => rows("sources WHERE user_id = $1", user.id) };
  },
  "chat attachment": async () => {
    const user = await employer();
    await db!.pg.query("UPDATE companies SET plan = 'ULTRA' WHERE id = $1", [user.companyId]);
    const room = await made(user, "/conversations", { audience: "EMPLOYER", title: "채팅" });
    return { user, path: `/conversations/${room}/attachments`, body: form("a.pdf", "application/pdf", PDF), count: () => rows("conversation_attachments WHERE conversation_id = $1", room) };
  },
  "chat": plain("/conversations", { title: "채팅" }, "conversations"),
  "company chat": async () => {
    const user = await employer();
    return { user, path: "/conversations", body: () => ({ audience: "EMPLOYER", title: "채팅" }), count: () => rows("conversations WHERE user_id = $1", user.id) };
  },
  "job": plain("/jobs", jobBody, "jobs"),
  "career evidence": plain("/career-evidence", { kind: "PROJECT", title: "결제", sourceText: "결제 서버를 만들었어요" }, "career_evidence"),
  "calendar event": plain("/calendar/events", { type: "CUSTOM", title: "일정", startsAt: "2027-01-01T00:00:00Z", endsAt: "2027-01-01T01:00:00Z" }, "calendar_events"),
  "interview": async () => {
    const user = await person();
    const applicationId = await application(user);
    return { user, path: "/interviews", body: () => ({ applicationId, title: "1차", scheduledAt: later(), timeZone: "Asia/Seoul" }), count: () => rows("interviews WHERE user_id = $1", user.id) };
  },
  "project run": async () => {
    const user = await person();
    const { id: plan } = await gapPlan(user);
    return { user, path: `/projects/${plan}/runs`, body: () => ({ provider: "CLAUDE_CODE", workingDirectory: "/tmp/app", prompt: "p" }), count: () => rows("cli_runs WHERE user_id = $1", user.id) };
  },
  "actions run": async () => {
    const user = await person();
    const plan = await graphPlan(user);
    return { user, path: `/projects/blueprints/${plan}/runs`, body: () => ({ runner: "GITHUB_ACTIONS" }), count: () => rows("cli_runs WHERE user_id = $1", user.id) };
  },
  "project evidence": async () => {
    const user = await person();
    const { id: plan, applicationId } = await gapPlan(user);
    const run = randomUUID();
    await db!.pg.query(
      "INSERT INTO cli_runs (id, user_id, project_id, application_id, provider, working_directory, executable, prompt, payload_hash, state) VALUES ($1, $2, $3, $4, 'CLAUDE_CODE', 'app', 'claude', 'p', 'h', 'VERIFYING')",
      [run, user.id, plan, applicationId]);
    return {
      user, path: `/projects/${plan}/evidence`,
      body: () => ({ runId: run, commitUrl: "https://github.com/ada/proj/commit/1", testCommand: "npm test", testOutput: "ok", exitCode: 0, metrics: [], summary: "s" }),
      count: () => rows("project_evidence WHERE user_id = $1", user.id),
    };
  },
  "submission draft": async () => {
    const user = await person();
    const applicationId = await application(user);
    const [doc, version] = [randomUUID(), randomUUID()];
    await db!.pg.query("INSERT INTO documents (id, user_id, application_id, title, kind, template, language, status) VALUES ($1, $2, $3, 'r', 'RESUME', 'SIMPLE', 'ko', 'FINALIZED')", [doc, user.id, applicationId]);
    await db!.pg.query("INSERT INTO document_versions (id, user_id, document_id, application_id, number, content) VALUES ($1, $2, $3, $4, 1, '{}')", [version, user.id, doc, applicationId]);
    await db!.pg.query("UPDATE documents SET latest_version_id = $2, finalized_version_id = $2 WHERE id = $1", [doc, version]);
    return {
      user, path: `/applications/${applicationId}/submission-drafts`, body: () => ({ expectedRevision: 1, mode: "MANUAL_RECORD", documentVersionIds: [version] }),
      count: () => rows("submission_drafts WHERE user_id = $1", user.id),
    };
  },
  "export": async () => {
    const user = await person();
    const id = await made(user, `/documents/${await source(user)}/profile`, {});
    const version = String((await db!.pg.query("SELECT latest_version_id AS id FROM documents WHERE id = $1", [id])).rows[0].id);
    return {
      user, path: `/documents/${id}/exports`, body: () => ({ versionId: version, format: "PDF", rendererVersion: "1" }),
      count: () => rows("document_exports WHERE user_id = $1", user.id),
    };
  },
  "offer report": async () => {
    const { user, id } = await offer();
    return { user, path: `/me/offers/${id}/report`, body: () => ({ reason: "spam" }), count: () => rows("offer_reports WHERE reporter_id = $1", user.id) };
  },
  "experiment event": async () => {
    const user = await person();
    const key = `same-${randomUUID()}`;
    await db!.pg.query("INSERT INTO experiments (key, variants) VALUES ($1, '[\"a\"]')", [key]);
    return { user, path: `/experiments/${key}/events`, body: () => ({ event: "seen" }), count: () => rows("experiment_events WHERE user_id = $1", user.id) };
  },
  "image": async () => {
    const user = await person();
    return { user, path: "/uploads/images", body: form("a.png", "image/png", PNG), count: () => rows("upload_images WHERE user_id = $1", user.id) };
  },
} satisfies Record<string, () => Promise<Call>>;

for (const [name, fixture] of Object.entries(cases)) {
  test(`${name}: a key that runs again makes no second row`, skip, async () => {
    const call = await fixture();
    const key = randomUUID();
    const first = await send(call, key);
    assert.ok(first.status < 300, JSON.stringify(first.body));
    const before_ = await call.count();
    const stored = bucket.objects.size;
    await loseAnswer(call.user, key);
    for (const attempt of ["taken over", "replayed"]) {
      const again = await send(call, key);
      if (attempt === "replayed" && again.error?.code === "IDEMPOTENCY_CONFLICT") {continue;}
      assert.deepEqual([again.status, again.error?.code], [409, "IDEMPOTENCY_CONFLICT"], `${attempt}: ${JSON.stringify(again.body)}`);
    }
    assert.equal(await call.count(), before_, "one row");
    assert.equal(bucket.objects.size, stored, "the first run's object is kept");
    const other = await send(call, randomUUID());
    assert.ok(other.status < 300, JSON.stringify(other.body));
    assert.ok(await call.count() > before_, "another key makes its own row");
  });

  test(`${name}: another person's same key makes their own row`, skip, async () => {
    const [one, two] = [await fixture(), await fixture()];
    const key = randomUUID();
    assert.ok((await send(one, key)).status < 300);
    const res = await send(two, key);
    assert.ok(res.status < 300, JSON.stringify(res.body));
    assert.ok(await two.count() >= 1);
  });
}

test("followup: a key that runs again books one check and tells the dispatcher once", skip, async () => {
  const call = await followup();
  const key = randomUUID();
  const kicks: Array<string> = [];
  assert.equal((await send(call, key, kicks)).status, 201);
  await loseAnswer(call.user, key);
  assert.equal((await send(call, key, kicks)).status, 409);
  assert.equal(await call.count(), 1);
  assert.equal(kicks.filter((url) => url.endsWith("/internal/followup")).length, 1);
});

for (const [name, fixture] of [["comment", comment], ["offer message", offerMessage]] as const) {
  test(`${name}: a key that runs again sends one notice`, skip, async () => {
    const call = await fixture();
    const key = randomUUID();
    assert.equal((await send(call, key)).status, 201);
    await loseAnswer(call.user, key);
    assert.equal((await send(call, key)).status, 409);
    assert.equal(await call.told(), 1);
  });
}

test("a key whose run wrote its row and then failed answers 409 on the retry, and keeps that answer", skip, async () => {
  const call = await comment();
  const key = randomUUID();
  const real = db!.queryAs(call.user, false, true);
  const failed = await db!.call(call.user, "POST", call.path, call.body(), {
    query: async (sql, params) => {
      if (sql.includes("notifications")) {throw new Error("the database went away");}
      return real(sql, params);
    },
  }, { realKeys: true, headers: { "idempotency-key": key } });
  assert.equal(failed.status, 500);
  assert.equal(await call.count(), 1, "the row is written");
  for (const attempt of ["retried", "replayed"]) {
    const again = await send(call, key);
    assert.deepEqual([again.status, again.error?.code], [409, "IDEMPOTENCY_CONFLICT"], `${attempt}: ${JSON.stringify(again.body)}`);
    assert.match(JSON.stringify(again.body), /its answer was not kept/, attempt);
  }
  assert.equal(await call.count(), 1);
});

test("an old pending key is not taken over with another body", skip, async () => {
  const call = await comment();
  const key = randomUUID();
  assert.equal((await send(call, key)).status, 201);
  await loseAnswer(call.user, key);
  const stored = () => db!.pg.query("SELECT id, request_hash FROM idempotency_keys WHERE user_id = $1 AND key = $2", [call.user.id, key]);
  const before_ = (await stored()).rows;
  const other = await send({ ...call, body: () => ({ body: "다른 댓글" }) }, key);
  assert.deepEqual([other.status, other.error?.code], [409, "IDEMPOTENCY_CONFLICT"]);
  assert.match(JSON.stringify(other.body), /idempotency key conflict/);
  assert.deepEqual((await stored()).rows, before_, "the old key stays");
  assert.equal(await call.count(), 1);
});
