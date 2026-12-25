// core-api runs on Cloudflare, apart from the AI server, so it can still tell the operators when that server is away.
import { one } from "./db.ts";
import type { Row } from "./db.ts";
import { errorForLog } from "./error-log.ts";
import { ts } from "./page.ts";
import { recordOpsAlert } from "./routes/routine-outcomes.ts";
import type { Ctx } from "./types.ts";

const ANSWER_TIMEOUT_MS = 10_000;
// Tries at 0, 30 and 90 s: a deploy may replace the containers for up to a minute.
const RETRY_WAITS_MS = [30_000, 60_000];
const REMIND_AFTER_MS = 2 * 60 * 60_000;
const KST_MS = 9 * 60 * 60_000;

type Watch = Pick<Ctx, "env" | "deps" | "now">;
type Wait = (ms: number) => Promise<void>;

const sleep: Wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const answers = async (http: typeof fetch, origin: string): Promise<boolean> => {
  try {
    return (await http(`${origin}/healthz`, { signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS) })).ok;
  } catch {
    return false;
  }
};

const staysSilent = async (http: typeof fetch, origin: string, wait: Wait): Promise<boolean> => {
  if (await answers(http, origin)) {return false;}
  for (const ms of RETRY_WAITS_MS) {
    await wait(ms);
    if (await answers(http, origin)) {return false;}
  }
  return true;
};

/** The names of the servers that did not answer. No address goes into a row or a mail. */
const silentServers = async (watch: Watch, wait: Wait): Promise<Array<string>> => {
  const servers = [
    { name: "작업 분배 서버(dispatcher)", origin: watch.env.DISPATCH_ORIGIN },
    { name: "AI 채팅 서버(push-bot)", origin: watch.env.AI_ORIGIN },
  ];
  const http = watch.deps.fetch ?? fetch;
  const silent = await Promise.all(servers.map(async ({ name, origin }) => {
    const base = (origin ?? "").trim().replace(/\/+$/, "");
    return base && await staysSilent(http, base, wait) ? name : "";
  }));
  return silent.filter(Boolean);
};

const kst = (at: Date): string => new Date(at.getTime() + KST_MS).toISOString().slice(0, 16).replace("T", " ");

const timeOf = (value: unknown): Date => new Date(String(ts(value)));

/** The newest alert and, while it says down, when that outage began. */
const lastState = async (watch: Watch): Promise<{ down: boolean; at: Date; since: Date } | null> => {
  const newest: Row | null = await one(watch.deps.query,
    "SELECT kind, created_at FROM ops_alerts WHERE kind IN ('server_down', 'server_back') ORDER BY created_at DESC LIMIT 1", []);
  if (!newest) {return null;}
  const at = timeOf(newest.created_at);
  if (newest.kind !== "server_down") {return { down: false, at, since: at };}
  const first = await one(watch.deps.query,
    "SELECT min(created_at) AS since FROM ops_alerts WHERE kind = 'server_down' AND created_at > "
    + "coalesce((SELECT max(created_at) FROM ops_alerts WHERE kind = 'server_back'), '-infinity'::timestamptz)", []);
  return { down: true, at, since: timeOf(first?.since ?? newest.created_at) };
};

const mailOf = (kind: string, subject: string, now: Date) => ({
  subject,
  key: `ops:${kind}:${now.toISOString()}`,
  // Without a row nothing remembers that a mail went out, so the mail key holds it to one an hour.
  keyIfUnwritten: `ops:${kind}:unwritten:${now.toISOString().slice(0, 13)}`,
});

const downText = (silent: Array<string>, when: string): string => [
  `${silent.join(", ")}가 응답하지 않아요.`,
  when,
  "",
  "이렇게 확인해 주세요.",
  "1. 호스팅 업체 화면에서 서버가 켜져 있는지 확인하세요.",
  "2. 서버에서 `docker compose ps`를 실행해 멈춘 컨테이너를 찾으세요.",
].join("\n");

export const watchServers = async (watch: Watch, wait: Wait = sleep): Promise<void> => {
  const silent = await silentServers(watch, wait);
  let last: Awaited<ReturnType<typeof lastState>> = null;
  let unknown = false;
  try {
    last = await lastState(watch);
  } catch (error) {
    unknown = true;
    console.error(`server watch could not read its last alert: ${errorForLog(error)}`);
  }
  if (silent.length === 0) {
    if (!last?.down) {return;}
    await recordOpsAlert(watch, "server_back",
      `AI 서버가 다시 응답해요.\n${kst(last.since)}(KST)부터 응답이 없었어요.`, null,
      mailOf("server_back", "[push-be] AI 서버가 다시 응답해요", watch.now));
    return;
  }
  if (last?.down && watch.now.getTime() - last.at.getTime() < REMIND_AFTER_MS) {return;}
  // With the state unknown the text keeps to the hour, so every check of that hour sends the same mail under one key.
  const when = unknown
    ? `${kst(watch.now).slice(0, 13)}시(KST)에 확인했어요. 데이터베이스에도 연결되지 않아 언제부터인지는 몰라요.`
    : `${kst(last?.down ? last.since : watch.now)}(KST)부터예요.`;
  await recordOpsAlert(watch, "server_down", downText(silent, when), null,
    mailOf("server_down", "[push-be] AI 서버가 응답하지 않아요", watch.now));
};
