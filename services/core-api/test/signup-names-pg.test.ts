// A company signs up through the gateway with a registration number in every name it types (BILLING_PG_URL).
import assert from "node:assert/strict";
import { createHash, randomInt } from "node:crypto";
import { test } from "node:test";

import { handle as front, resetLimits as resetFront } from "../../gateway/src/handler.ts";
import { handle } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { livePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const NUMBER = "900101-1234567";
const MASKED = "900101-1******";

const nts = (async (input: RequestInfo | URL) => {
  const row = String(input instanceof Request ? input.url : input).includes("/validate") ? { valid: "01" } : { b_stt_cd: "01" };
  return new Response(JSON.stringify({ data: [row] }), { status: 200 });
}) as typeof fetch;

test("the display name, the company name and the representative are masked where they are stored and read", { skip: URL_ ? false : "BILLING_PG_URL is not set" }, async () => {
  const pg = await livePg(String(URL_));
  const email = `owner-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const bNo = `7${String(randomInt(1e9)).padStart(9, "0")}`;
  const phone = `+8210${String(randomInt(1e8)).padStart(8, "0")}`;
  const mails: Array<string> = [];
  const texts: Array<string> = [];
  const deps = {
    query: pg.query, fetch: nts,
    mailer: { send: async (mail: { text: string }) => { mails.push(mail.text); } },
    sms: { send: async (_to: string, code: string) => { texts.push(code); } },
  };
  const env = { APP_ENV: "production", APP_WEB_ORIGIN: "https://web.example", NTS_SERVICE_KEY: "nts-key", REAL_POSTINGS_ENABLED: "true" };
  const core = { fetch: (request: Request) => handle(request, env, deps) };
  const post = async (path: string, body: Record<string, string | boolean | undefined>) => {
    resetLimits();
    resetFront();
    const res = await front(new Request("https://api.example/api/v1/auth/email/" + path, {
      method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" }, body: JSON.stringify(body),
    }), { CORE: core }, { query: async () => [] });
    const answer: { data?: { token?: string; accessToken?: string } } = await res.clone().json();
    assert.ok(res.status < 300, `${path} ${res.status} ${await res.text()}`);
    return answer.data?.token ?? answer.data?.accessToken;
  };
  try {
    await post("signup", { email, displayName: `담당 ${NUMBER}`, accountType: "EMPLOYER", agreeTerms: true });
    const token = await post("signup/code", { email, code: mails[0]?.match(/\d{6}/)?.[0] });
    await post("signup/business", { token, bNo, startDt: "20200101", pNm: `대표 ${NUMBER}`, bNm: `푸시 ${NUMBER}` });
    await post("signup/phone/send", { token, phone });
    await post("signup/phone", { token, phone, code: texts[0] });
    const owner = await post("verify", { token, password: `pw-${crypto.randomUUID()}` });

    const { rows } = await pg.query(
      "SELECT u.display_name, c.name, c.legal_name, c.representative_name FROM users u JOIN company_members m ON m.user_id = u.id JOIN companies c ON c.id = m.company_id WHERE lower(u.email) = lower($1)",
      [email]);
    assert.deepEqual(rows, [{ display_name: `담당 ${MASKED}`, name: `푸시 ${MASKED}`, legal_name: rows[0]?.legal_name, representative_name: `대표 ${MASKED}` }]);
    const [other, session, token2] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const later = new Date(Date.now() + 3_600_000).toISOString();
    await pg.query("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, $2, $3, $4)", [other, "test", other, "reader"]);
    await pg.query("INSERT INTO user_consents (user_id, reference_data, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1, true, $2, now(), now(), now())", [other, "1.4"]);
    await pg.query("INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4)", [session, other, crypto.randomUUID(), later]);
    await pg.query("INSERT INTO access_tokens (id, user_id, token_hash, refresh_token_id, expires_at) VALUES ($1, $2, $3, $4, $5)",
      [crypto.randomUUID(), other, createHash("sha256").update(token2).digest("hex"), session, later]);
    const call = async (bearer: string | undefined, path: string, body?: string) => {
      resetLimits();
      const res = await core.fetch(new Request(`https://core.example/api/v1/${path}`, {
        method: body ? "POST" : "GET", body, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      }));
      const text = await res.text();
      assert.ok(res.status < 300, `${path} ${res.status} ${text}`);
      return text;
    };
    const posting: { data: { id: string } } = JSON.parse(await call(owner, "postings", JSON.stringify({
      title: "개발자", jobCategory: "dev", careerMin: 0, location: "서울", employmentType: "full_time", description: "서버를 만들어요",
    })));
    const read = await call(token2, `postings/${posting.data.id}`);
    assert.ok(read.includes(MASKED) && !read.includes(NUMBER), read);
    await pg.query("DELETE FROM users WHERE id = $1", [other]);
  } finally {
    await pg.query("DELETE FROM companies WHERE b_no = $1", [bNo]);
    await pg.query("DELETE FROM users WHERE lower(email) = lower($1)", [email]);
    await pg.query("DELETE FROM contact_email_codes WHERE user_id IS NULL AND email = $1", [email]);
    await pg.close();
  }
});
