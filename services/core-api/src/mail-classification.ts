import { recordAuditEvent } from "./audit.ts";
import { query } from "./db.ts";
import { asJsonObject, isJsonObject } from "./json.ts";
import type { Ctx } from "./types.ts";
import { outside } from "./outside.ts";
import { errorForLog } from "./error-log.ts";

export const MAIL_CATEGORIES = ["RECRUITING", "INTERVIEW", "RESULT", "OTHER"] as const;
export type MailCategory = (typeof MAIL_CATEGORIES)[number];

export type MailMessage = {
  id: string;
  sender: string;
  subject: string;
  snippet: string;
};

export type RuleVerdict = {
  /** null means the rules cannot decide; the light model sees only these. */
  category: MailCategory | null;
  certain: boolean;
};

// Domains that only send recruiting mail. A message from one of them is a clear recruiting signal.
const PLATFORM_DOMAINS = [
  "saramin.co.kr", "jobkorea.co.kr", "wanted.co.kr", "jumpit.co.kr", "rallit.com",
  "rocketpunch.com", "rememberapp.co.kr", "jobplanet.co.kr", "incruit.com",
  "albamon.com", "alba.co.kr", "catch.co.kr", "greetinghr.com",
  "linkedin.com", "indeed.com", "greenhouse.io", "lever.co", "workable.com",
];

const INTERVIEW_WORDS = ["면접", "interview"];
const RESULT_WORDS = ["불합격", "합격", "최종 결과", "채용 결과", "채용결과", "오퍼", "처우"];
const RECRUITING_WORDS = [
  "서류 전형", "서류전형", "코딩테스트", "코딩 테스트", "과제 전형", "지원서 접수",
  "입사지원", "채용 전형", "지원 접수", "경력기술서",
];
const WEAK_WORDS = [
  "채용", "지원", "서류", "전형", "이력서", "경력", "모집", "공고", "입사", "과제",
  "application", "position", "recruit", "career",
];
const WEAK_SENDER_WORDS = ["hr", "recruit", "career", "jobs", "talent", "hire", "채용", "인사"];

const senderDomain = (sender: string): string => {
  const match = /[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/.exec(sender);
  return match ? match[1].toLowerCase() : "";
};

const senderLocal = (sender: string): string => {
  const match = /([\w.+-]+)@[\w-]+(?:\.[\w-]+)+/.exec(sender);
  return match ? match[1].toLowerCase() : sender.toLowerCase();
};

const hasAny = (text: string, words: ReadonlyArray<string>): boolean => words.some((word) => text.includes(word));

const isPlatform = (domain: string): boolean =>
  PLATFORM_DOMAINS.some((platform) => domain === platform || domain.endsWith("." + platform));

/**
 * First pass over synced Gmail metadata. Only `certain` results are written without the model;
 * `certain: false` means the message is worth one light-model look.
 */
export const classifyByRules = (message: MailMessage): RuleVerdict => {
  const sender = `${message.sender} ${senderDomain(message.sender)} ${senderLocal(message.sender)}`;
  const text = `${message.subject}\n${message.snippet}`.toLowerCase();
  const domain = senderDomain(message.sender);
  if (hasAny(text, INTERVIEW_WORDS)) {return { category: "INTERVIEW", certain: true };}
  if (hasAny(text, RESULT_WORDS)) {return { category: "RESULT", certain: true };}
  if (hasAny(text, RECRUITING_WORDS)) {return { category: "RECRUITING", certain: true };}
  if (isPlatform(domain)) {return { category: "RECRUITING", certain: true };}
  if (hasAny(text, WEAK_WORDS) || hasAny(sender, WEAK_SENDER_WORDS)) {
    return { category: null, certain: false };
  }
  return { category: "OTHER", certain: true };
};

const isCategory = (value: unknown): value is MailCategory =>
  typeof value === "string" && (MAIL_CATEGORIES as ReadonlyArray<string>).includes(value);

/** One batched light-model call. An unreachable/unconfigured AI leaves the messages unclassified. */
export const classifyWithAi = async (
  ctx: Ctx,
  messages: ReadonlyArray<MailMessage>,
): Promise<Map<string, MailCategory>> => {
  const out = new Map<string, MailCategory>();
  const origin = (ctx.env.AI_ORIGIN || "").trim().replace(/\/+$/, "");
  if (!origin || messages.length === 0) {return out;}
  const headers = new Headers({
    "content-type": "application/json",
    "x-push-internal": "1",
    "x-request-id": ctx.rid,
  });
  const secret = (ctx.env.AI_SHARED_SECRET || "").trim();
  if (secret) {headers.set("x-push-ai-secret", secret);}
  let res: Response;
  try {
    res = await outside(ctx.deps.fetch ?? fetch, "classify")(origin + "/internal/mail/classify", {
      method: "POST",
      headers,
      body: JSON.stringify({
        userId: ctx.user.id,
        messages: messages.map((m) => ({
          id: m.id,
          sender: m.sender.slice(0, 320),
          subject: m.subject.slice(0, 500),
          snippet: m.snippet.slice(0, 1000),
        })),
      }),
    });
  } catch (error) {
    console.error(`mail classification failed: ${messages.length} left unclassified, ${errorForLog(error)}`);
    return out;
  }
  if (!res.ok) {
    console.error(`mail classification failed: ${messages.length} left unclassified, status ${res.status}`);
    return out;
  }
  const body: unknown = await res.json().catch(() => null);
  if (!isJsonObject(body)) {
    console.error(`mail classification failed: ${messages.length} left unclassified, no JSON`);
    return out;
  }
  const payload = asJsonObject(body.data);
  const raw = payload.categories ?? payload.results;
  const wanted = new Set(messages.map((m) => m.id));
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const row = asJsonObject(item);
      if (typeof row.id === "string" && wanted.has(row.id) && isCategory(row.category)) {
        out.set(row.id, row.category);
      }
    }
  } else {
    for (const [id, category] of Object.entries(asJsonObject(raw))) {
      if (wanted.has(id) && isCategory(category)) {out.set(id, category);}
    }
  }
  return out;
};

/**
 * Classify the messages of one sync that have no classification yet. Already classified rows are
 * never selected, so a second sync writes nothing for them (X-01).
 */
export const classifyNewMessages = async (ctx: Ctx, externalIds: ReadonlyArray<string>): Promise<number> => {
  const ids = [...new Set(externalIds)].slice(0, 200);
  if (ids.length === 0) {return 0;}
  const rows = await query(ctx.deps.query,
    `SELECT external_id, sender, subject, snippet FROM google_messages
     WHERE user_id = $1 AND classified_at IS NULL
       AND external_id IN (SELECT jsonb_array_elements_text($2::jsonb))`,
    [ctx.user.id, JSON.stringify(ids)]);
  const pending: Array<MailMessage> = rows.rows.map((row) => ({
    id: String(row.external_id), sender: String(row.sender ?? ""),
    subject: String(row.subject ?? ""), snippet: String(row.snippet ?? ""),
  }));
  if (pending.length === 0) {return 0;}
  const decided = new Map<string, MailCategory>();
  const ambiguous: Array<MailMessage> = [];
  for (const message of pending) {
    const verdict = classifyByRules(message);
    if (verdict.certain && verdict.category) {decided.set(message.id, verdict.category);}
    else {ambiguous.push(message);}
  }
  // One call per sync, bounded like the Gmail fetch budget.
  const fromAi = await classifyWithAi(ctx, ambiguous.slice(0, 30));
  for (const [id, category] of fromAi) {decided.set(id, category);}
  if (decided.size === 0) {return 0;}
  const updates = [...decided].map(([external_id, category]) => ({ external_id, category }));
  await query(ctx.deps.query,
    `UPDATE google_messages AS g SET mail_category = v.category, classified_at = $2
     FROM jsonb_to_recordset($3::jsonb) AS v(external_id text, category text)
     WHERE g.user_id = $1 AND g.external_id = v.external_id AND g.classified_at IS NULL`,
    [ctx.user.id, ctx.now.toISOString(), JSON.stringify(updates)]);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "gmail.classified",
    trigger: "user",
    step: "googleSync",
    actor: { kind: "user", userId: ctx.user.id },
    args: { messages: decided.size },
  });
  return decided.size;
};