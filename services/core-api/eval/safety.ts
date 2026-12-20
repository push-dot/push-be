const SAFE_ENVS = new Set(["", "test", "testing", "ci", "local", "dev", "development"]);
const SAFE_DB_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "db", "postgres", "host.docker.internal"]);
const TEST_USERS = new Set([
  "88888888-8888-4888-8888-888888888888",
  "99999999-9999-4999-8999-999999999999",
  "12345678-1234-4678-9234-567812345678",
  "00000000-0000-4000-8000-000000000001",
]);

export class UnsafeEvalEnvironment extends Error {}

const list = (value: string | undefined): Array<string> =>
  (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);

const dbHosts = (env: NodeJS.ProcessEnv): Array<string> => {
  const hosts: Array<string> = [];
  for (const name of ["DATABASE_URL", "BILLING_PG_URL"]) {
    const raw = (env[name] ?? "").trim();
    if (raw) {hosts.push(new URL(raw).hostname);}
  }
  if ((env.PGHOST ?? "").trim()) {hosts.push((env.PGHOST ?? "").trim());}
  return hosts;
};

/** M-156: refuse a production DB host, APP_ENV or account before the eval sends anything. */
export const checkEvalEnvironment = (env: NodeJS.ProcessEnv = process.env): void => {
  const appEnv = (env.APP_ENV ?? "").trim().toLowerCase();
  if (!SAFE_ENVS.has(appEnv)) {
    throw new UnsafeEvalEnvironment(`APP_ENV=${appEnv || "(empty)"} is not a test environment`);
  }
  const allowedHosts = new Set([...SAFE_DB_HOSTS, ...list(env.EVAL_ALLOWED_DB_HOSTS)]);
  for (const host of dbHosts(env)) {
    if (!allowedHosts.has(host)) {
      throw new UnsafeEvalEnvironment(`database host ${host} is not a test database`);
    }
  }
  const user = (env.EVAL_USER_ID ?? "88888888-8888-4888-8888-888888888888").trim();
  if (!new Set([...TEST_USERS, ...list(env.EVAL_TEST_USER_IDS)]).has(user)) {
    throw new UnsafeEvalEnvironment(`EVAL_USER_ID=${user} is not a known test account`);
  }
  const email = (env.EVAL_ACCOUNT_EMAIL ?? "").trim().toLowerCase();
  if (email && !["@example.com", "@test.local", "@test"].some((suffix) => email.endsWith(suffix))) {
    throw new UnsafeEvalEnvironment(`EVAL_ACCOUNT_EMAIL=${email} is not a test account`);
  }
};

export const requireSafeEvalEnvironment = (env: NodeJS.ProcessEnv = process.env): void => {
  try {
    checkEvalEnvironment(env);
  } catch (error) {
    if (!(error instanceof UnsafeEvalEnvironment)) {throw error;}
    process.stderr.write(`eval safety: ${error.message}\n`);
    process.exit(2);
  }
};