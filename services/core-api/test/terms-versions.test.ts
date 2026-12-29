import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { agreedTermsVersion, compareVersions, legalDocuments, termsValid } from "../src/terms-versions.ts";
import type { CoreEnv } from "../src/types.ts";
import { readJson } from "../test-support/recorder.ts";

// 1.4 is published on 2027-03-02 and takes effect 30 days later.
const ENV = { TERMS_1_4_PUBLISHED_ON: "2027-03-02" };
const kst = (day: string, time = "00:00:00"): Date => new Date(`${day}T${time}+09:00`);
const VERSIONS = ["1.0", "1.1", "1.2", "1.3", "1.4"];
const validAt = (now: Date): Array<string> => VERSIONS.filter((version) => termsValid(version, ENV, now));

test("termsValid: 1.1, 1.2, 1.3 and 1.4 before and after each effective day", () => {
  assert.deepEqual(validAt(kst("2026-12-22")), ["1.1", "1.2", "1.3", "1.4"]);
  assert.deepEqual(validAt(kst("2027-01-19", "23:59:59")), ["1.1", "1.2", "1.3", "1.4"]);
  assert.deepEqual(validAt(kst("2027-01-20")), ["1.3", "1.4"]);
  // Publishing asks nobody again; only the effective day does.
  assert.deepEqual(validAt(kst("2027-03-02")), ["1.3", "1.4"]);
  assert.deepEqual(validAt(kst("2027-03-31", "23:59:59")), ["1.3", "1.4"]);
  assert.deepEqual(validAt(kst("2027-04-01")), ["1.4"]);
});

test("termsValid: no agreement, an unknown form and a later minor version", () => {
  const now = kst("2027-04-01");
  for (const version of [null, "", "v9", "2026-10-29", "1.4.1"]) {assert.equal(termsValid(version, ENV, now), false);}
  assert.equal(compareVersions("1.10", "1.9") > 0, true);
  assert.equal(termsValid("1.10", ENV, now), true);
});

test("without a publish day, or with a value that is not a day, 1.4 does not exist and 1.3 stays enough", () => {
  for (const env of [{}, { TERMS_1_4_PUBLISHED_ON: "" }, { TERMS_1_4_PUBLISHED_ON: "soon" }, { TERMS_1_4_PUBLISHED_ON: "2027-13-40" }]) {
    assert.equal(termsValid("1.3", env, kst("2030-01-01")), true);
    assert.equal(agreedTermsVersion("1.4", env, kst("2030-01-01")), null);
    assert.equal(legalDocuments(env, kst("2030-01-01"), "ko").version, "1.3");
  }
});

test("an agreement to 1.4 is taken from its publish day, and to 1.3 until 1.4 takes effect", () => {
  const taken = (now: Date) => VERSIONS.filter((version) => agreedTermsVersion(version, ENV, now) === version);
  assert.deepEqual(taken(kst("2026-12-22")), ["1.1", "1.2", "1.3"]);
  assert.deepEqual(taken(kst("2027-03-01", "23:59:59")), ["1.3"]);
  assert.deepEqual(taken(kst("2027-03-02")), ["1.3", "1.4"]);
  assert.deepEqual(taken(kst("2027-04-01")), ["1.4"]);
  assert.equal(agreedTermsVersion(undefined, ENV, kst("2027-03-02")), "1.3");
  assert.equal(agreedTermsVersion(undefined, ENV, kst("2027-04-01")), null);
});

const legalAt = async (now: Date, lang?: string, env: CoreEnv = {}) => {
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1/legal", lang ? { headers: { "accept-language": lang } } : {}),
    { APP_ENV: "production", ...ENV, ...env },
    { query: async (sql) => ({ rows: sql.includes("rate_limits") ? [{ hits: 1 }] : [], rowCount: 1 }), now: () => now });
  assert.equal(res.status, 200);
  return (await readJson<{ data: ReturnType<typeof legalDocuments> }>(res)).data;
};

test("GET /api/v1/legal is public and names the current and the previous documents", async () => {
  const before = await legalAt(kst("2026-12-22"));
  assert.equal(before.version, "1.3");
  assert.equal(before.effectiveOn, "2027-01-20");
  assert.equal(before.previous, null);
  assert.equal(before.documents.privacyConsent.url, "https://push.devcyjoon.tech/privacy-consent/1.3");
  assert.deepEqual(await legalAt(kst("2026-12-22"), "ko-KR"), before);

  const announced = await legalAt(kst("2027-03-02"));
  assert.deepEqual(announced, {
    version: "1.4",
    effectiveOn: "2027-04-01",
    documents: {
      termsOfService: { version: "1.4", effectiveOn: "2027-04-01", url: "https://push.devcyjoon.tech/terms/1.4" },
      privacyPolicy: { version: "1.4", effectiveOn: "2027-04-01", url: "https://push.devcyjoon.tech/privacy/1.4" },
      privacyConsent: { version: "1.4", effectiveOn: "2027-04-01", url: "https://push.devcyjoon.tech/privacy-consent/1.4" },
      marketingConsent: { version: "1.4", effectiveOn: "2027-04-01", url: "https://push.devcyjoon.tech/marketing-consent/1.4" },
      paidTerms: { version: "1.3", effectiveOn: "2027-01-20", url: "https://push.devcyjoon.tech/paid-terms/1.3" },
    },
    previous: {
      version: "1.3",
      effectiveOn: "2027-01-20",
      termsOfServiceUrl: "https://push.devcyjoon.tech/terms/1.3",
      privacyPolicyUrl: "https://push.devcyjoon.tech/privacy/1.3",
    },
  });
  assert.deepEqual(await legalAt(kst("2027-03-02"), "ko-KR"), announced);
  assert.equal((await legalAt(kst("2027-04-01"))).previous, null);

  resetLimits();
  const both = await handle(new Request("https://core.example/api/v1/legal"), {
    APP_ENV: "production", TERMS_1_4_PUBLISHED_ON: "2027-04-01", TERMS_1_5_PUBLISHED_ON: "2027-05-11",
  }, { query: async (sql) => ({ rows: sql.includes("rate_limits") ? [{ hits: 1 }] : [], rowCount: 1 }), now: () => kst("2027-05-11") });
  assert.equal(both.status, 200);
  const named = (await readJson<{ data: { version: string; previous: { version: string } | null } }>(both)).data;
  assert.equal(named.version, "1.5");
  assert.equal(named.previous?.version, "1.4");
});

test("an English request names the English page, and LEGAL_SITE names the host", async () => {
  const english = await legalAt(kst("2027-03-02"), "en-US");
  assert.deepEqual(english, {
    version: "1.4",
    effectiveOn: "2027-04-01",
    documents: {
      termsOfService: { version: "1.4", effectiveOn: "2027-04-01", url: "https://push.devcyjoon.tech/terms/1.4?lang=en" },
      privacyPolicy: { version: "1.4", effectiveOn: "2027-04-01", url: "https://push.devcyjoon.tech/privacy/1.4?lang=en" },
      privacyConsent: { version: "1.4", effectiveOn: "2027-04-01", url: "https://push.devcyjoon.tech/privacy-consent/1.4?lang=en" },
      marketingConsent: { version: "1.4", effectiveOn: "2027-04-01", url: "https://push.devcyjoon.tech/marketing-consent/1.4?lang=en" },
      paidTerms: { version: "1.3", effectiveOn: "2027-01-20", url: "https://push.devcyjoon.tech/paid-terms/1.3?lang=en" },
    },
    previous: {
      version: "1.3",
      effectiveOn: "2027-01-20",
      termsOfServiceUrl: "https://push.devcyjoon.tech/terms/1.3?lang=en",
      privacyPolicyUrl: "https://push.devcyjoon.tech/privacy/1.3?lang=en",
    },
  });

  const draft = await legalAt(kst("2027-03-02"), undefined, { LEGAL_SITE: "https://draft.example/" });
  assert.deepEqual(draft, {
    version: "1.4",
    effectiveOn: "2027-04-01",
    documents: {
      termsOfService: { version: "1.4", effectiveOn: "2027-04-01", url: "https://draft.example/terms/1.4" },
      privacyPolicy: { version: "1.4", effectiveOn: "2027-04-01", url: "https://draft.example/privacy/1.4" },
      privacyConsent: { version: "1.4", effectiveOn: "2027-04-01", url: "https://draft.example/privacy-consent/1.4" },
      marketingConsent: { version: "1.4", effectiveOn: "2027-04-01", url: "https://draft.example/marketing-consent/1.4" },
      paidTerms: { version: "1.3", effectiveOn: "2027-01-20", url: "https://draft.example/paid-terms/1.3" },
    },
    previous: {
      version: "1.3",
      effectiveOn: "2027-01-20",
      termsOfServiceUrl: "https://draft.example/terms/1.3",
      privacyPolicyUrl: "https://draft.example/privacy/1.3",
    },
  });
});
