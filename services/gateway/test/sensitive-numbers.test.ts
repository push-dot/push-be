import assert from "node:assert/strict";
import { test } from "node:test";

import vectors from "../../../packages/contracts/sensitive-number-vectors.json" with { type: "json" };
import { handle } from "../src/handler.ts";
import { maskSensitiveNumbersInBody } from "../src/middleware/sensitive-numbers.ts";

const sent = async (path: string, body: string, headers: Record<string, string> = {}, signed = false): Promise<string> => {
  const request = new Request("https://api.example" + path, {
    method: "POST", body, headers: { "content-type": "application/json; charset=utf-8", authorization: "Bearer t", ...headers },
  });
  const out = await maskSensitiveNumbersInBody(request, path, async () => signed);
  assert.equal(out.headers.get("authorization"), "Bearer t");
  return out.text();
};

const BODY = JSON.stringify({ text: "내 번호는 900101-1234567" });
const MASKED = JSON.stringify({ text: "내 번호는 900101-1******" });

test("chat, Code, core and AI service bodies leave the gateway masked", async () => {
  for (const path of ["/api/v1/bots/b/messages/stream", "/api/v1/conversations/c/messages", "/api/v1/code/sessions", "/api/v1/career-evidence", "/api/v1/jobs/j/analyze"]) {
    assert.equal(await sent(path, BODY), MASKED, path);
  }
});

const authBody = (value: string, typed: string) => JSON.stringify({
  displayName: typed, bNm: typed, pNm: typed, legalName: typed, fullName: { givenName: typed }, somethingNew: typed,
  password: value, code: value, codeVerifier: value, token: value, refreshToken: value, identityToken: value, nonce: value, pushToken: value, phone: value, email: value, bNo: value,
});

test("under auth and the vault every text is masked but the fields a sign-in or a secret needs", async () => {
  const NUMBER = "900101-1234567";
  assert.equal(await sent("/api/v1/auth/email/signup", authBody(NUMBER, NUMBER)), authBody(NUMBER, "900101-1******"));
  const secret = (site: string) => JSON.stringify({ site: { name: site }, fields: { username: NUMBER, password: NUMBER, code: NUMBER, value: NUMBER }, requestId: NUMBER });
  assert.equal(await sent("/api/v1/vault/secrets", secret(NUMBER)), secret("900101-1******"));
});

test("signed webhooks and signed worker calls go on as they are", async () => {
  for (const path of ["/api/v1/webhooks/github", "/api/v1/billing/webhook", "/api/v1/billing/webhook/app-store", "/api/v1/billing/iap/verify", "/api/v1/billing/toss/topup-confirm", "/api/v1/internal/ingest"]) {
    assert.equal(await sent(path, BODY), BODY, path);
  }
  assert.equal(await sent("/api/v1/documents", BODY, { "x-push-body-sha256": "0" }, true), BODY);
  assert.equal(await sent("/api/v1/sources", BODY, { "content-type": "application/pdf" }), BODY);
});

test("tokens, hashes and storage keys a program made arrive unchanged", async () => {
  const program = JSON.stringify({ token: "ab900101-1234567cd", payloadHash: "f9001011234567e", imageKey: "images/4111111111111111" });
  assert.equal(await sent("/api/v1/me/devices", program), program);
  const key = JSON.stringify({ key: "sk-4111111111111111" });
  assert.equal(await sent("/api/v1/me/code-keys/openai", key), key);
});

/** One case of the fixed list for every kind, and a resident number in full-width digits. */
const SAMPLES = [
  ...["RESIDENT_NUMBER", "PASSPORT", "DRIVER_LICENCE", "CARD", "CARD_CODE", "ACCOUNT", "HEALTH_INSURANCE", "SSN"].map((kind) =>
    vectors.masked.find((item) => item.kinds.length === 1 && item.kinds[0] === kind)),
  vectors.masked.find((item) => /[０-９]/.test(item.text) && item.kinds[0] === "RESIDENT_NUMBER"),
];

/** Every text a person types, as its route takes it: the path and the body with `$` for the text. */
const TYPED: ReadonlyArray<[string, string]> = [
  ["me/profile", `{"displayName":$}`], ["me/profile", `{"headline":$}`], ["me/profile", `{"intro":$}`], ["me/profile", `{"skills":[$]}`],
  ["me/profile", `{"careers":[{"company":$}]}`], ["me/profile", `{"careers":[{"role":$}]}`], ["me/profile", `{"careers":[{"description":$}]}`],
  ["me/links", `{"title":$}`], ["posts", `{"title":$}`], ["posts", `{"body":$}`], ["posts/p", `{"title":$,"body":$}`],
  ["posts/p/comments", `{"body":$}`], ["posts/p/comments", `{"body":$,"parentId":"c"}`], ["posts/p/comments/c", `{"body":$}`],
  ["me/offers/o/messages", `{"body":$}`], ["me/offers/o/accept", `{"reply":$}`], ["me/offers/o/report", `{"reason":$}`],
  ["me/content-reports", `{"note":$}`], ["calendar/events", `{"title":$,"notes":$,"location":$}`], ["profiles/p/offer", `{"message":$}`],
  ["conversations", `{"title":$}`], ["conversations/c", `{"title":$}`], ["conversations/c/messages/stream", `{"text":$}`],
  ["postings", `{"title":$,"location":$,"description":$}`], ["postings", `{"requirements":[$],"preferred":[$],"skills":[$]}`],
  ["postings", `{"workConditions":{"note":$}}`], ["postings/p", `{"description":$}`], ["companies/me", `{"intro":$,"industry":$}`],
  ["auth/email/signup", `{"displayName":$}`], ["auth/email/signup/business", `{"bNm":$,"pNm":$}`], ["auth/email/signup/invite", `{"displayName":$}`],
  ["me/memories/m", `{"text":$}`], ["documents/d", `{"title":$}`],
];

test("every text a person types is masked on its way in, for every kind", async () => {
  for (const sample of SAMPLES) {
    assert.ok(sample);
    for (const [path, body] of TYPED) {
      const filled = (value: string) => body.replaceAll("$", () => JSON.stringify(value));
      assert.equal(await sent(`/api/v1/${path}`, filled(sample.text)), filled(sample.masked), `${path} ${body} ${sample.kinds[0]}`);
    }
  }
});

test("a number inside a link is masked in the address of a company and of a saved link", async () => {
  for (const [path, field] of [["companies/me", "website"], ["me/links", "url"]]) {
    const body = (value: string) => JSON.stringify({ [field]: value });
    assert.equal(await sent(`/api/v1/${path}`, body("https://a.example/?q=900101-1234567")), body("https://a.example/?q=900101-1******"));
    assert.equal(await sent(`/api/v1/${path}`, body("https://a.example/?card=4111111111111111")), body("https://a.example/?card=************1111"));
  }
});

test("a body without such a number keeps its bytes", async () => {
  const raw = `{ "phone": "010-1234-5678",  "n": 1.0 }`;
  assert.equal(await sent("/api/v1/me/profile", raw), raw);
});

test("a client that sends the signature headers itself is masked all the same", async () => {
  let got = "";
  const core = { fetch: async (request: Request) => { got = await request.text(); return Response.json({ data: {} }); } };
  await handle(new Request("https://api.example/api/v1/career-evidence", {
    method: "POST", body: BODY,
    headers: {
      "content-type": "application/json", authorization: "Bearer t", "content-length": String(BODY.length),
      "x-push-body-sha256": "0".repeat(64), "x-push-internal-sig": "0".repeat(64), "x-push-internal-ts": String(Math.floor(Date.now() / 1000)),
    },
  }), { INTERNAL_API_SECRET: "test-only", CORE: core }, { query: async () => [] });
  assert.equal(got, MASKED);
});
