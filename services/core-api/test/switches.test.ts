import assert from "node:assert/strict";
import { test } from "node:test";
import { refuseSwitchedOff, siteWritesOff, switchedOff } from "../src/switches.ts";
import type { CoreEnv } from "../src/types.ts";

const ID = "00000000-0000-4000-8000-000000000001";
// refuseSwitchedOff reads the environment, the user's agreement and the time, nothing else of the context.
const by = (env: CoreEnv, termsVersion = "1.4") => ({ env, user: { termsVersion }, now: new Date("2027-01-01T00:00:00Z") });

const CREATES: ReadonlyArray<[string, string, string]> = [
  ["POST", `/api/v1/bots/${ID}/routines`, "BOT_CHECKS_ENABLED"],
  ["PATCH", `/api/v1/routines/${ID}`, "BOT_CHECKS_ENABLED"],
  ["PUT", `/api/v1/bots/${ID}/event-triggers`, "BOT_CHECKS_ENABLED"],
  ["POST", "/api/v1/me/check-feedback", "BOT_CHECKS_ENABLED"],
  ["POST", "/api/v1/me/company-verification", "COMPANY_MAIL_ENABLED"],
  ["POST", "/api/v1/me/company-verification/email", "COMPANY_MAIL_ENABLED"],
  ["POST", `/api/v1/projects/${ID}/runs`, "PROJECT_RUNS_ENABLED"],
  ["POST", `/api/v1/projects/blueprints/${ID}/runs`, "PROJECT_RUNS_ENABLED"],
];

test("production refuses to create what is switched off, and each switch opens only its own feature", () => {
  for (const [method, path, name] of CREATES) {
    for (const env of [{}, { APP_ENV: "production" }]) {
      assert.throws(() => refuseSwitchedOff(by(env), method, path), { status: 403, code: "FEATURE_DISABLED" }, path);
    }
    assert.doesNotThrow(() => refuseSwitchedOff(by({ APP_ENV: "development" }), method, path), path);
    assert.doesNotThrow(() => refuseSwitchedOff(by({ [name]: "true" }), method, path), path);
    const others = { BOT_CHECKS_ENABLED: "true", COMPANY_MAIL_ENABLED: "true", PROJECT_RUNS_ENABLED: "true", [name]: "" };
    assert.throws(() => refuseSwitchedOff(by(others), method, path), { code: "FEATURE_DISABLED" }, path);
  }
});

test("routines and triggers are switched off for a user terms 1.4 do not apply to, the other switches are not", () => {
  const on = { BOT_CHECKS_ENABLED: "true", COMPANY_MAIL_ENABLED: "true", PROJECT_RUNS_ENABLED: "true" };
  for (const [method, path, name] of CREATES) {
    const run = () => refuseSwitchedOff(by(on, "1.3"), method, path);
    if (name === "BOT_CHECKS_ENABLED") {
      assert.throws(run, { status: 403, code: "FEATURE_DISABLED" }, path);
    } else {
      assert.doesNotThrow(run, path);
    }
  }
});

test("reading and deleting stay open on production", () => {
  for (const [method, path] of [
    ["GET", `/api/v1/bots/${ID}/routines`], ["DELETE", `/api/v1/routines/${ID}`], ["GET", `/api/v1/bots/${ID}/event-triggers`],
    ["GET", "/api/v1/me/company-verification"], ["DELETE", "/api/v1/me/company-verification"],
    ["GET", `/api/v1/projects/${ID}/runs`], ["GET", "/api/v1/projects"], ["POST", `/api/v1/projects/${ID}/select`],
  ]) {
    assert.doesNotThrow(() => refuseSwitchedOff(by({}), method, path), path);
  }
  assert.equal(switchedOff({}, "BOT_CHECKS_ENABLED"), true);
});

test("a secret and a site session are stored only while BOT_SITE_ACTIONS_ENABLED is true", () => {
  for (const [method, path] of [
    ["POST", "/api/v1/vault/secrets"], ["POST", "/api/v1/internal/vault/requests"], ["PUT", "/api/v1/internal/vault/site-sessions/shop.example.test"],
  ]) {
    assert.throws(() => refuseSwitchedOff(by({}), method, path), { status: 403, code: "FEATURE_DISABLED" }, path);
    assert.throws(() => refuseSwitchedOff(by({ APP_ENV: "development" }), method, path), { status: 403, code: "FEATURE_DISABLED" }, path);
    assert.doesNotThrow(() => refuseSwitchedOff(by({ BOT_SITE_ACTIONS_ENABLED: "true" }), method, path), path);
  }
  for (const [method, path] of [
    ["GET", "/api/v1/vault/secrets"], ["DELETE", `/api/v1/vault/secrets/${ID}`], ["GET", "/api/v1/vault/sites"], ["DELETE", "/api/v1/vault/sites/shop.example.test"],
    ["POST", "/api/v1/vault/secrets/cancel"], ["GET", "/api/v1/internal/vault/site-sessions/shop.example.test"], ["DELETE", "/api/v1/internal/vault/site-sessions/shop.example.test"],
  ]) {
    assert.doesNotThrow(() => refuseSwitchedOff(by({}), method, path), path);
  }
  assert.equal(siteWritesOff({}), true);
});
