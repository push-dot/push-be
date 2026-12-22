import assert from "node:assert/strict";
import { test } from "node:test";
import { refuseSwitchedOff, siteWritesOff, switchedOff } from "../src/switches.ts";

const ID = "00000000-0000-4000-8000-000000000001";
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
      assert.throws(() => refuseSwitchedOff(env, method, path), { status: 403, code: "FEATURE_DISABLED" }, path);
    }
    assert.doesNotThrow(() => refuseSwitchedOff({ APP_ENV: "development" }, method, path), path);
    assert.doesNotThrow(() => refuseSwitchedOff({ [name]: "true" }, method, path), path);
    const others = { BOT_CHECKS_ENABLED: "true", COMPANY_MAIL_ENABLED: "true", PROJECT_RUNS_ENABLED: "true", [name]: "" };
    assert.throws(() => refuseSwitchedOff(others, method, path), { code: "FEATURE_DISABLED" }, path);
  }
});

test("reading and deleting stay open on production", () => {
  for (const [method, path] of [
    ["GET", `/api/v1/bots/${ID}/routines`], ["DELETE", `/api/v1/routines/${ID}`], ["GET", `/api/v1/bots/${ID}/event-triggers`],
    ["GET", "/api/v1/me/company-verification"], ["DELETE", "/api/v1/me/company-verification"],
    ["GET", `/api/v1/projects/${ID}/runs`], ["GET", "/api/v1/projects"], ["POST", `/api/v1/projects/${ID}/select`],
  ]) {
    assert.doesNotThrow(() => refuseSwitchedOff({}, method, path), path);
  }
  assert.equal(switchedOff({}, "BOT_CHECKS_ENABLED"), true);
});

test("a secret and a site session are stored only while BOT_SITE_ACTIONS_ENABLED is true", () => {
  for (const [method, path] of [
    ["POST", "/api/v1/vault/secrets"], ["POST", "/api/v1/internal/vault/requests"], ["PUT", "/api/v1/internal/vault/site-sessions/shop.example.test"],
  ]) {
    assert.throws(() => refuseSwitchedOff({}, method, path), { status: 403, code: "FEATURE_DISABLED" }, path);
    assert.throws(() => refuseSwitchedOff({ APP_ENV: "development" }, method, path), { status: 403, code: "FEATURE_DISABLED" }, path);
    assert.doesNotThrow(() => refuseSwitchedOff({ BOT_SITE_ACTIONS_ENABLED: "true" }, method, path), path);
  }
  for (const [method, path] of [
    ["GET", "/api/v1/vault/secrets"], ["DELETE", `/api/v1/vault/secrets/${ID}`], ["GET", "/api/v1/vault/sites"], ["DELETE", "/api/v1/vault/sites/shop.example.test"],
    ["POST", "/api/v1/vault/secrets/cancel"], ["GET", "/api/v1/internal/vault/site-sessions/shop.example.test"], ["DELETE", "/api/v1/internal/vault/site-sessions/shop.example.test"],
  ]) {
    assert.doesNotThrow(() => refuseSwitchedOff({}, method, path), path);
  }
  assert.equal(siteWritesOff({}), true);
});
