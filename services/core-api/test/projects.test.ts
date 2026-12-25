import assert from "node:assert/strict";
import { test } from "node:test";

import { ctxFor, readJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-10-21T00:00:00Z");
const ENV = { APP_ENV: "production", PROJECT_RUNS_ENABLED: "true" };

const APP = "22222222-2222-4222-8222-222222222222";

test("a run is not inserted when moving its selected blueprint loses the revision race", async () => {
  const { handle } = await import("../src/handler.ts");
  const BP = "44444444-4444-4444-8444-444444444444";
  let stored = 0;
  const { query } = recorder((sql) => {
    if (sql.startsWith("SELECT") && sql.includes("FROM project_blueprints WHERE id = $1")) {
      return [{ id: BP, revision: 2, application_id: APP, state: "SELECTED", title: "t", created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" }];
    }
    if (sql.includes("INSERT INTO cli_runs")) {
      // Another request moved the blueprint first: no row passes a revision guard.
      const guarded = sql.includes("revision = $11") && sql.indexOf("revision = $11") < sql.indexOf("INSERT INTO cli_runs");
      if (!guarded) {stored += 1;}
      return [{ runs: guarded ? 0 : 1, moved: 0 }];
    }
    if (sql.startsWith("SELECT revision FROM project_blueprints")) {return [{ revision: 3 }];}
    return null;
  });
  const res = await handle(new Request(`https://core.example/api/v1/projects/${BP}/runs`, {
    method: "POST",
    headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-000000000003", "content-type": "application/json" },
    body: JSON.stringify({ provider: "CODEX", workingDirectory: "/w", prompt: "go" }),
  }), ENV, { query, now: () => NOW });
  assert.equal(res.status, 409);
  assert.equal(stored, 0);
});

test("submitted evidence is marked self-reported, never verified", async () => {
  const { handle } = await import("../src/handler.ts");
  const BP = "44444444-4444-4444-8444-444444444445";
  const RUN = "55555555-5555-4555-8555-555555555555";
  const { calls, query } = recorder((sql) => {
    if (sql.startsWith("SELECT") && sql.includes("FROM project_blueprints WHERE id = $1")) {
      return [{ id: BP, revision: 1, application_id: APP, state: "IN_PROGRESS", title: "t", created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" }];
    }
    if (sql.startsWith("SELECT") && sql.includes("FROM cli_runs")) {
      return [{ id: RUN, revision: 2, project_id: BP, application_id: APP, state: "VERIFYING", commit_sha: null, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" }];
    }
    return null;
  });
  const res = await handle(new Request(`https://core.example/api/v1/projects/${BP}/evidence`, {
    method: "POST",
    headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-000000000013", "content-type": "application/json" },
    body: JSON.stringify({ runId: RUN, commitUrl: "https://example.test/c", testCommand: "npm test", testOutput: "ok", exitCode: 0, summary: "s" }),
  }), ENV, { query, now: () => NOW });
  assert.equal(res.status, 201);
  const body: { data: { status: string; verificationMethod: string | null } } = await res.json();
  assert.equal(body.data.status, "PENDING");
  assert.equal(body.data.verificationMethod, "SELF_REPORTED");
  assert.ok(calls.some((c) => c.sql.includes("INSERT INTO project_evidence") && c.sql.includes("'SELF_REPORTED'")));
});

const bpAccessCtx = (query: ReturnType<typeof recorder>["query"], plan: string, body: unknown = { path: "CREDIT" }) => {
  const base = ctxFor({ query }, ENV, NOW);
  return {
    ...base,
    request: new Request("https://core.example/api/v1/projects/blueprints/x/access", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    url: new URL("https://core.example/api/v1/projects/blueprints/x/access"),
    user: { ...base.user, plan },
  };
};

test("a PRO blueprint records the credit path", async () => {
  const { recordBlueprintAccess } = await import("../src/routes/blueprint-access.ts");
  const BP = "44444444-4444-4444-8444-444444444446";
  const { query, calls } = recorder((sql) => {
    if (sql.startsWith("SELECT id, state, access_path")) {return [{ id: BP, state: "DRAFT", access_path: null }];}
    if (sql.includes("billing_ledger")) {return [{ balance_after: "27000000" }];}
    if (sql.startsWith("UPDATE project_blueprints SET access_path")) {return [{ id: BP, state: "DRAFT", access_path: "CREDIT" }];}
    return null;
  });
  const res = await recordBlueprintAccess(bpAccessCtx(query, "PRO"), BP);
  assert.equal(res.status, 200);
  const body = await readJson<{ data: { status: string; path: string } }>(res);
  assert.deepEqual(body.data, { id: BP, status: "DRAFT", path: "CREDIT" });
  assert.ok(calls.some((c) => c.sql.startsWith("UPDATE project_blueprints SET access_path")));
});

test("a FREE blueprint gets one credit trial and the second use asks for a plan", async () => {
  const { recordBlueprintAccess } = await import("../src/routes/blueprint-access.ts");
  const BP = "44444444-4444-4444-8444-444444444447";
  const { query } = recorder((sql) => {
    if (sql.startsWith("SELECT id, state, access_path")) {return [{ id: BP, state: "DRAFT", access_path: null }];}
    if (sql.startsWith("SELECT 1 AS used")) {return [{ used: 1 }];}
    return null;
  });
  await assert.rejects(
    () => recordBlueprintAccess(bpAccessCtx(query, "FREE"), BP),
    (err: { status: number; code: string }) => err.status === 403 && err.code === "PLAN_REQUIRED",
  );
});

test("a FREE blueprint can always take the BYOK path", async () => {
  const { recordBlueprintAccess } = await import("../src/routes/blueprint-access.ts");
  const BP = "44444444-4444-4444-8444-444444444448";
  const { query, calls } = recorder((sql) => {
    if (sql.startsWith("SELECT id, state, access_path")) {return [{ id: BP, state: "DRAFT", access_path: null }];}
    if (sql.startsWith("UPDATE project_blueprints SET access_path")) {return [{ id: BP, state: "DRAFT", access_path: "BYOK" }];}
    return null;
  });
  const res = await recordBlueprintAccess(bpAccessCtx(query, "FREE", { path: "BYOK" }), BP);
  assert.equal(res.status, 200);
  assert.ok(!calls.some((c) => c.sql.includes("billing_ledger")));
});

test("a blueprint keeps the path it already recorded", async () => {
  const { recordBlueprintAccess } = await import("../src/routes/blueprint-access.ts");
  const BP = "44444444-4444-4444-8444-444444444449";
  const { query } = recorder((sql) => {
    if (sql.startsWith("SELECT id, state, access_path")) {return [{ id: BP, state: "DRAFT", access_path: "CREDIT" }];}
    return null;
  });
  const same = await recordBlueprintAccess(bpAccessCtx(query, "FREE", { path: "CREDIT" }), BP);
  assert.equal(same.status, 200);
  await assert.rejects(
    () => recordBlueprintAccess(bpAccessCtx(query, "PRO", { path: "BYOK" }), BP),
    (err: { status: number; code: string }) => err.status === 409 && err.code === "ACCESS_PATH_LOCKED",
  );
});

test("the blueprint status route returns the recorded path", async () => {
  const { getBlueprintAccess } = await import("../src/routes/blueprint-access.ts");
  const BP = "44444444-4444-4444-8444-44444444444a";
  const { query } = recorder((sql) => {
    if (sql.startsWith("SELECT id, state, access_path")) {return [{ id: BP, state: "DRAFT", access_path: "BYOK" }];}
    return null;
  });
  const res = await getBlueprintAccess(ctxFor({ query }, ENV, NOW), BP);
  assert.equal(res.status, 200);
  assert.deepEqual(await readJson(res), { data: { id: BP, status: "DRAFT", path: "BYOK" } });
});
