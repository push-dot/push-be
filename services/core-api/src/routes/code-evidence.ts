import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { HttpError, data, fieldError, requireUuid, sha256Hex } from "../http.ts";
import type { Json, JsonObject } from "../json.ts";
import { langOf } from "../reply-lang.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";

export const CODE_SESSIONS = "/api/v1/internal/code-sessions";

const PUBLISHED = /^\/api\/v1\/internal\/code-sessions\/([^/]+)\/published$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const TITLE = { ko: "프로젝트를 경력에 넣을까요?", en: "Add this project to your career?" };
const OPTIONS = [
  { id: "add", label: "넣기" },
  { id: "edit", label: "고치기" },
  { id: "skip", label: "안 넣기" },
];
const OPTIONS_EN = [
  { id: "add", label: "Add" },
  { id: "edit", label: "Edit" },
  { id: "skip", label: "Don't add" },
];

const text = (value: Json | undefined): string => (typeof value === "string" ? value : "");

const httpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
};

const stringList = (value: Json | undefined): Array<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0).slice(0, 20) : [];

const existingEvidence = async (q: Query, userId: string, sessionId: string, publishId: string): Promise<JsonObject | null> => {
  const row = await one(q,
    "SELECT id FROM career_evidence WHERE user_id = $1 AND provenance->>'codeSessionId' = $2 AND provenance->>'publishId' = $3",
    [userId, sessionId, publishId]);
  if (!row) {return null;}
  const evidenceId = String(row.id);
  const approval = await one(q,
    "SELECT id FROM approvals WHERE user_id = $1 AND kind = 'EVIDENCE_DRAFT' AND tool_args->>'evidenceId' = $2 ORDER BY created_at LIMIT 1",
    [userId, evidenceId]);
  return { evidenceId, approvalId: approval ? String(approval.id) : null };
};

const recordPublishedProject = async (ctx: Ctx, sessionIdRaw: string): Promise<Response> => {
  const body = await readObject(ctx.request);
  const userId = requireUuid(text(body.userId), "userId");
  if (userId !== ctx.user.id) {throw new HttpError(403, "FORBIDDEN", "not your session");}
  const sessionId = requireUuid(sessionIdRaw, "id");
  const publishId = requireUuid(text(body.publishId), "publishId");
  const repo = text(body.repo).trim();
  if (!REPO.test(repo)) {throw fieldError("repo", "must be owner/name");}
  const rawPrUrl = text(body.prUrl).trim();
  if (rawPrUrl && !httpUrl(rawPrUrl)) {throw fieldError("prUrl", "must be an http(s) URL");}
  const prUrl = rawPrUrl || null;
  const session = await one(ctx.deps.query,
    `SELECT s.title, s.conversation_id, c.bot_id
     FROM code.code_sessions s LEFT JOIN conversations c ON c.id = s.conversation_id
     WHERE s.id = $1 AND s.owner_user_id = $2`,
    [sessionId, userId]);
  if (!session) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  // A draft can be read by the Bot, on our AI account, before the user answers its card. What a run on the user's own API key wrote stays out of it.
  if (await one(ctx.deps.query, "SELECT 1 AS own FROM code_run_credits WHERE session_id = $1 AND own_key IS NOT NULL LIMIT 1", [sessionId])) {
    return data(200, { evidenceId: null, approvalId: null }, ctx.rid);
  }
  const summary = text(body.summary).trim();
  const files = stringList(body.files);
  const sessionTitle = typeof session.title === "string" ? session.title.trim() : "";
  const lang = langOf(null, ctx.user.locale);
  const title = (text(body.title).trim() || sessionTitle || (lang === "en" ? "Code project" : "코드 프로젝트")).slice(0, 200);
  const fileFacts = files.length > 0
    ? (lang === "en" ? `${files.length} changed files: ${files.join(", ")}` : `바뀐 파일 ${files.length}개: ${files.join(", ")}`)
    : (lang === "en" ? "No changed files" : "바뀐 파일 없음");
  const repoLine = lang === "en" ? `Repository: ${repo}` : `저장소: ${repo}`;
  const sourceText = [summary, repoLine, prUrl ? `PR: ${prUrl}` : "", fileFacts].filter(Boolean).join("\n");
  const sourceUrl = prUrl ?? `https://github.com/${repo}`;
  const provenance = { codeSessionId: sessionId, publishId, repo, prUrl };
  const now = ctx.now.toISOString();
  const conversationId = session.conversation_id === null || session.conversation_id === undefined ? null : String(session.conversation_id);
  const botId = session.bot_id === null || session.bot_id === undefined ? null : String(session.bot_id);
  const transaction = ctx.deps.transaction;
  if (!transaction) {throw new HttpError(500, "INTERNAL", "transaction unavailable");}
  const result = await transaction(async (q) => {
    // Two notices of one publish take turns, so the second one finds the draft of the first.
    await query(q, "SELECT pg_advisory_xact_lock(hashtext('code-evidence:' || $1))", [publishId]);
    const already = await existingEvidence(q, userId, sessionId, publishId);
    if (already) {return { status: 200, body: already };}
    const evidenceId = crypto.randomUUID();
    await query(q,
      `INSERT INTO career_evidence (id, user_id, revision, kind, title, source_text, source_url, skills, verification_status, provenance, supersedes_id, archived, created_at, updated_at)
       VALUES ($1, $2, 1, 'PROJECT', $3, $4, $5, '[]'::jsonb, 'PENDING', $6::jsonb, NULL, false, $7, $7)`,
      [evidenceId, userId, title, sourceText, sourceUrl, JSON.stringify(provenance), now]);
    if (!conversationId || !botId) {return { status: 201, body: { evidenceId, approvalId: null } };}
    const approvalId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const cardOptions = lang === "en" ? OPTIONS_EN : OPTIONS;
    const cardTitle = TITLE[lang];
    const options = JSON.stringify(cardOptions);
    const toolArgs = JSON.stringify({ evidenceId, summary: sourceText });
    const choice = JSON.stringify({
      type: "choice",
      id: approvalId,
      kind: "EVIDENCE_DRAFT",
      title: cardTitle,
      options: cardOptions,
      evidenceId,
      summary: sourceText,
    });
    await query(q,
      `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, conversation_id, title, options, tool_args)
       VALUES ($1, $2, 'EVIDENCE_DRAFT', $3, $4, 'PENDING', $5, $6, $7::jsonb, $8::jsonb)`,
      [approvalId, userId, evidenceId, await sha256Hex(options), conversationId, cardTitle, options, toolArgs]);
    await query(q,
      `INSERT INTO chat_jobs (id, user_id, conversation_id, payload, status, created_at, updated_at)
       VALUES ($1, $2, $3, '{}'::jsonb, 'DONE', $4, $4)`,
      [jobId, userId, conversationId, now]);
    await query(q,
      "INSERT INTO chat_events (job_id, type, payload) VALUES ($1, 'choice', $2::jsonb)",
      [jobId, choice]);
    return { status: 201, body: { evidenceId, approvalId } };
  });
  return data(result.status, result.body, ctx.rid);
};

export const dispatchCodeEvidence = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const match = ctx.request.method === "POST" ? PUBLISHED.exec(path) : null;
  return match ? recordPublishedProject(ctx, match[1]) : null;
};