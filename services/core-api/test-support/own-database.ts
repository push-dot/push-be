// Loaded with --import before a test file: a file that uses Postgres gets a copy of BILLING_PG_URL of its own, so no
// file sees the rows of another. The copy is dropped when the process ends; a killed process leaves it to the next one.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const COPY = /^t_([0-9]+)_[0-9a-f]{8}$/;
const RETRY_MS = 200;
const GIVE_UP_MS = 20_000;

const usesDatabase = (file: string | undefined): boolean =>
  file !== undefined && existsSync(file) && /BILLING_PG_URL|botsPg/.test(readFileSync(file, "utf8"));

const quoted = (name: string): string => `"${name.replaceAll("\"", "\"\"")}"`;

const psql = (server: string, sql: string) => spawnSync("psql", [server, "-XAtq", "-v", "ON_ERROR_STOP=1", "-c", sql], { encoding: "utf8" });

const run = (server: string, sql: string): string => {
  const done = psql(server, sql);
  if (done.status !== 0) {throw new Error(`psql failed: ${done.error?.message ?? done.stderr}`);}
  return done.stdout;
};

const drop = (server: string, name: string): void => {
  const done = psql(server, `DROP DATABASE IF EXISTS ${quoted(name)} WITH (FORCE)`);
  if (done.status !== 0) {process.stderr.write(`test database ${name} not dropped: ${done.error?.message ?? done.stderr}\n`);}
};

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const dropLeftCopies = (server: string): void => {
  for (const name of run(server, "SELECT datname FROM pg_database").split("\n")) {
    const pid = COPY.exec(name)?.[1];
    if (pid && !running(Number(pid))) {drop(server, name);}
  }
};

const copyOf = async (given: string): Promise<string> => {
  const url = new URL(given);
  if (!LOCAL_HOSTS.has(url.hostname)) {throw new Error(`BILLING_PG_URL must name a local server for tests, not ${url.hostname}`);}
  const template = decodeURIComponent(url.pathname.slice(1));
  const name = `t_${process.pid}_${randomBytes(4).toString("hex")}`;
  url.pathname = "/postgres";
  const server = url.toString();
  dropLeftCopies(server);
  const until = Date.now() + GIVE_UP_MS;
  for (;;) {
    const made = psql(server, `CREATE DATABASE ${quoted(name)} TEMPLATE ${quoted(template)}`);
    if (made.status === 0) {break;}
    if (!made.stderr?.includes("is being accessed by other users") || Date.now() >= until) {
      throw new Error(`no copy of database ${template}: ${made.error?.message ?? made.stderr}`
        + "If it is in use, close what is connected to it (psql, a local server) and run the tests again.");
    }
    await sleep(RETRY_MS);
  }
  process.on("exit", () => { drop(server, name); });
  // A copy does not carry the rights on the database itself (db/migrations/0178_recorded_access.sql).
  run(server, `REVOKE TEMPORARY ON DATABASE ${quoted(name)} FROM PUBLIC`);
  url.pathname = `/${name}`;
  return url.toString();
};

const given = process.env.BILLING_PG_URL;
if (given && usesDatabase(process.argv[1])) {process.env.BILLING_PG_URL = await copyOf(given);}
