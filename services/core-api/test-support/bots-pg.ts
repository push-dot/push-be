import type { Query, Row } from "../src/db.ts";
import type { JsonObject } from "../src/json.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";
import { livePg } from "../test/parity/pg.ts";

// Node's fetch cancels a request's body when a clone of it is collected (undici 6.21), and the routes clone requests.
// The clones are kept for the life of the test process.
const clones: Array<Request> = [];
const original: TypedPropertyDescriptor<(this: Request) => Request> | undefined = Object.getOwnPropertyDescriptor(Request.prototype, "clone");
Request.prototype.clone = function clone(this: Request): Request {
  const copy = original?.value?.call(this);
  if (!copy) {throw new Error("this Request has no clone");}
  clones.push(copy);
  return copy;
};

const NOW = "2026-11-12T00:00:00.000Z";
const env: CoreEnv = { APP_ENV: "production", BOT_CHECKS_ENABLED: "true", COMPANY_MAIL_ENABLED: "true", PROJECT_RUNS_ENABLED: "true", REAL_POSTINGS_ENABLED: "true" };

export type Person = { id: string; plan: string; companyId?: string };
type Answer = {
  status: number;
  data: Row;
  error: { code: string; details: Row } | undefined;
  /** The whole body, for the keys beside data: limit, page. */
  body: Row;
};

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
// A list route answers an array in data; tests read it through viaJson, so data keeps the Row type the object routes use.
const isData = (value: unknown): value is Row => typeof value === "object" && value !== null;
const errorOf = (value: unknown): Answer["error"] =>
  (isObject(value) && typeof value.code === "string" ? { code: value.code, details: isObject(value.details) ? value.details : {} } : undefined);

/** The bot routes on a migrated Postgres: sign-in, rate limit and idempotency are faked, every other statement is real. */
export const botsPg = async (url: string) => {
  const pg = await livePg(url, 20);
  const people: Array<string> = [];
  const companies: Array<string> = [];

  const queryAs = (user: Person, realLimits = false, realKeys = false): Query => async (sql, params = []) => {
    if (sql.includes("rate_limits") && !realLimits) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("access_tokens")) {
      const agreed = await pg.query("SELECT terms_version FROM user_consents WHERE user_id = $1 AND age14_at IS NOT NULL", [user.id]);
      const row: Row = {
        id: user.id, display_name: "bot test", locale: "ko", plan: user.plan, subscription_status: "NONE",
        stripe_customer_id: null, period_ends_at: null, created_at: NOW, token_expires_at: "2099-01-01T00:00:00Z", login_at: new Date().toISOString(),
        is_employer: user.companyId !== undefined, company_id: user.companyId ?? null, company_role: user.companyId ? "ADMIN" : null,
      };
      // As before for an account without a consent row (employer()): no column, so no gate.
      if (agreed.rows[0]) {row.consented_terms_version = agreed.rows[0].terms_version;}
      return { rows: [row], rowCount: 1 };
    }
    if (!realKeys && sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: crypto.randomUUID() }], rowCount: 1 };}
    if (!realKeys && sql.includes("idempotency_keys")) {return { rows: [], rowCount: 0 };}
    return pg.query(sql, params);
  };

  const person = async (plan: string, consent = true): Promise<Person> => {
    const id = crypto.randomUUID();
    people.push(id);
    await pg.query(
      "INSERT INTO users (id, provider, provider_subject, display_name, plan, phone, contact_email, contact_email_verified_at) VALUES ($1::uuid, 'test', $1::uuid::text, 'bot test', $2, '+' || translate($1::uuid::text, '-abcdef', ''), 'bot@test.example', now())",
      [id, plan]);
    // Terms 1.4 and age 14 always (the API answers 403 TERMS_REQUIRED without them); the AI transfer notice only with consent.
    await pg.query(
      "INSERT INTO user_consents (user_id, reference_data, terms_version, age14_at, service_terms_at, privacy_at, ai_transfer_at, ai_transfer_version) "
      + "VALUES ($1::uuid, $2, '1.4', now(), now(), now(), CASE WHEN $2 THEN now() END, CASE WHEN $2 THEN '1.0' END)",
      [id, consent]);
    return { id, plan };
  };

  const posting = async (company: string, status = "OPEN"): Promise<string> => {
    const companyId = crypto.randomUUID();
    const id = crypto.randomUUID();
    companies.push(companyId);
    await pg.query("INSERT INTO companies (id, name) VALUES ($1::uuid, $2)", [companyId, company]);
    await pg.query(
      `INSERT INTO job_postings (id, company_id, company, title, job_category, career_min, location, employment_type, description, status)
       VALUES ($1::uuid, $2::uuid, $3, 'Backend', 'dev', 0, 'Seoul', 'full_time', 'd', $4)`,
      [id, companyId, company, status]);
    return id;
  };

  /** An employer account with this login email, the ADMIN of a company that is business-verified unless verified is false. */
  const employer = async (company: string, email: string, verified = true): Promise<Person> => {
    const companyId = crypto.randomUUID();
    const id = crypto.randomUUID();
    companies.push(companyId);
    people.push(id);
    await pg.query("INSERT INTO companies (id, name, verified_at) VALUES ($1::uuid, $2, CASE WHEN $3::boolean THEN now() END)", [companyId, company, verified]);
    await pg.query("INSERT INTO users (id, provider, provider_subject, display_name, plan, is_employer, email) VALUES ($1::uuid, 'test', $1::uuid::text, 'employer test', 'FREE', true, $2)", [id, email]);
    await pg.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'ADMIN')", [companyId, id]);
    return { id, plan: "FREE", companyId };
  };

  const call = async (
    user: Person, method: string, path: string, body?: unknown, extra: Partial<Deps> = {},
    { env: envExtra = {}, headers: headersExtra = {}, realLimits = false, realKeys = false }: { env?: Partial<CoreEnv>; headers?: Record<string, string>; realLimits?: boolean; realKeys?: boolean } = {},
  ): Promise<Answer> => {
    resetLimits();
    const headers = new Headers({ authorization: "Bearer bots-pg", "content-type": "application/json", ...headersExtra });
    if (method === "POST" && !headers.has("idempotency-key")) {headers.set("idempotency-key", crypto.randomUUID());}
    // The boundary of a form belongs in the header, so Request writes it.
    if (body instanceof FormData) {headers.delete("content-type");}
    const res = await handle(new Request("https://core.example/api/v1" + path, {
      method,
      headers,
      body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
    }), { ...env, ...envExtra }, { query: queryAs(user, realLimits, realKeys), transaction: pg.transaction, now: () => new Date(), ...extra });
    const text = await res.text();
    const parsed: unknown = text === "" ? {} : JSON.parse(text);
    const json = isObject(parsed) ? parsed : {};
    return { status: res.status, data: isData(json.data) ? json.data : {}, error: errorOf(json.error), body: json };
  };

  /**
   * For the hourly run settlement: it sweeps every user, and another test file's runs are in the same database, so a
   * moved clock would settle them under that file. This query shows the job only the runs of the people made here.
   */
  const ownRuns: Query = (sql, params = []) => (sql.includes("ORDER BY created_at LIMIT")
    ? pg.query(sql.replace("WHERE status = 'RESERVED'", `WHERE user_id = ANY($${params.length + 1}::uuid[]) AND status = 'RESERVED'`), [...params, people])
    : pg.query(sql, params));

  const close = async (): Promise<void> => {
    try {
      await pg.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [people]);
      await pg.query("DELETE FROM companies WHERE id = ANY($1::uuid[])", [companies]);
    } finally {
      await pg.close();
    }
  };

  return { pg, person, employer, posting, queryAs, call, ownRuns, close };
};

export type BotsPg = Awaited<ReturnType<typeof botsPg>>;
