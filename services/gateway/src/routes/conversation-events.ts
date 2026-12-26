import { formatJsonTimestamp, pyJson } from "../time.ts";
import type { DbValue, Deps, FrontEnv, JsonObject } from "../types.ts";
import { observabilityConfig, reportError } from "../observability.ts";
import { errorForLog } from "../error-log.ts";
import { asBool, rateLimited, sha256Hex, unavailable } from "../http.ts";
import { openSharedStream } from "../middleware/ratelimit-leases.ts";
import { tsText } from "../middleware/ratelimit-sql.ts";
import { rowOf } from "./conversation-shared.ts";
import type { Row } from "./conversation-shared.ts";
import { ignored } from "../ignored.ts";

// Each poll is a Neon read that waits in the database for the next row (migration 0190), for WAIT_MS at most.
// After rows the next read is POLL_MS later, so fast tokens do not use up MAX_POLLS; a full page is read again
// at once so a replay is not slowed to one page a poll. A read that could not wait backs off to MAX_POLL_MS.
const WAIT_MS = 2000;
const POLL_MS = 250;
const MAX_POLL_MS = 1000;
const EVENT_PAGE = 200;
const POLL_RETRIES = 2;
const POLL_RETRY_MS = 100;
const SERVICE = "gateway";

// A company conversation is read by current members only, so a stream of one asks again while it is open.
const MEMBER_CHECK_MS = 10_000;
// $1 job, $2 the reader; null is the job's own user, who is the reader of the stream a send opens.
const MEMBER_SQL = "SELECT c.company_id, (c.company_id IS NULL OR EXISTS (SELECT 1 FROM company_members m "
  + "WHERE m.company_id = c.company_id AND m.user_id = COALESCE($2::uuid, j.user_id))) AS member "
  + "FROM chat_jobs j JOIN conversations c ON c.id = j.conversation_id WHERE j.id = $1::uuid";

/** Who reads a stream whose conversation is, or may be, a company's. */
export type Reader = { userId: string | null };

const EVENTS_SQL = "SELECT id, type, payload, " + tsText("created_at") + " AS created_at FROM chat_events "
  + `WHERE job_id = $1::uuid AND id > $2 ORDER BY id LIMIT ${EVENT_PAGE}`;

// A row with a null id says the read waited and nothing came. No rows say it did not wait.
const WAIT_SQL = "SELECT id, type, payload, " + tsText("created_at") + " AS created_at "
  + `FROM chat_events_wait($1::uuid, $2, ${WAIT_MS}, ${EVENT_PAGE})`;

// An idle connection still delivers one no-op frame the app accepts, so its reconnect budget
// resets while the job has no events. Workers Free allows 50 subrequests per invocation, so the
// stream must close and let the app resume instead of polling on inside one invocation.
const MAX_POLLS = 20;
const keepaliveFrame = (seq: number, at: unknown): string => "data: " + pyJson({
  type: "notice",
  text: "",
  seq,
  at: formatJsonTimestamp(at),
  turn: `keepalive:${crypto.randomUUID()}`,
}) + "\n\n";

export const jobEvents = async (request: Request, jobId: string, start: number, env: FrontEnv, deps: Deps, rid: string, bot = false, conversationId: string | null = null, first: JsonObject | null = null, reader: Reader | null = null): Promise<Response> => {
  const slot = await openSharedStream(deps, await sha256Hex(request.headers.get("authorization") || ""));
  if (slot === "unavailable") {return unavailable(rid);}
  if (!slot) {return rateLimited(rid, Date.now(), "too many open streams");}
  const { release, renew } = slot;
  let after = start;
  const version = a2uiVersion(request);
  const polls = Math.min(MAX_POLLS, Math.max(1, Number(env.SSE_MAX_POLLS || "20") || 20));
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => { setTimeout(r, ms); }));
  // A waiting read that fails, or whose function is missing, turns this stream to the plain read and its pauses.
  let canWait = true;
  const readEvents = async (): Promise<{ rows: Array<Row>; waited: boolean }> => {
    for (let attempt = 0; ; attempt++) {
      const waits = canWait;
      try {
        const rows = await deps.query(waits ? WAIT_SQL : EVENTS_SQL, [jobId, after]);
        const waited = waits && rows.length > 0 && rows[0].id === null;
        return { rows: waited ? [] : rows, waited };
      } catch (error) {
        if (waits) {
          canWait = false;
          console.warn(JSON.stringify({ eventWait: "off", error: errorForLog(error) }));
        }
        if (attempt >= POLL_RETRIES) {throw error;}
        await sleep(POLL_RETRY_MS * 2 ** attempt);
      }
    }
  };
  const clock = (): number => (deps.now?.() ?? new Date()).getTime();
  let watched = reader;
  let checkedAt = clock();
  // False once the reader of a company conversation is no member of it. A personal conversation is asked once.
  const stillReads = async (): Promise<boolean> => {
    if (!watched || clock() - checkedAt < MEMBER_CHECK_MS) {return true;}
    checkedAt = clock();
    const row = (await deps.query(MEMBER_SQL, [jobId, watched.userId]))[0];
    if (row && (row.company_id === null || row.company_id === undefined)) {watched = null;}
    return asBool(row?.member);
  };
  const encoder = new TextEncoder();
  let open = true;
  const stream = new ReadableStream({
    async start(controller) {
      const send = (frame: string) => {
        if (!open) {return;}
        try { controller.enqueue(encoder.encode(frame)); }
        catch { open = false; }
      };
      send("retry: 400\n\n");
      if (first) {
        send("data: " + pyJson({ type: "user_message", id: first.id, text: first.text, masked: first.masked }) + "\n\n");
      }
      let iteration = 0;
      try {
        let idle = 0;
        let delivered = false;
        let lastRenewed = Date.now();
        for (let i = 0; i < polls; i++) {
          if (!open) {break;}
          const nowMs = Date.now();
          if (nowMs - lastRenewed >= 20_000) {
            lastRenewed = nowMs;
            await renew();
          }
          iteration = i;
          if (!(await stillReads())) {break;}
          const { rows, waited } = await readEvents();
          let terminal = false;
          for (const row of rows) {
            after = Number(row.id);
            const payload = payloadOf(row);
            if (hidden(row.type, payload, bot, version)) {continue;}
            send(sseFrame(row, payload, jobId, version));
            delivered = true;
            if (row.type === "done" || row.type === "error" || row.type === "cancelled") {
              terminal = true;
              break;
            }
          }
          if (terminal || !open) {break;}
          if (!delivered) {
            send(keepaliveFrame(after, deps.now?.() ?? new Date()));
            delivered = true;
          }
          if (rows.length >= EVENT_PAGE) {continue;}
          idle = rows.length ? 0 : idle + 1;
          if (i + 1 < polls) {
            if (rows.length === 0) {send(": ping\n\n");}
            if (!waited) {await sleep(Math.min(MAX_POLL_MS, POLL_MS * 2 ** Math.max(0, idle - 1)));}
          }
        }
      } catch (error) {
        const context = {
          job_id: jobId,
          conversation_id: conversationId ?? "",
          poll_iteration: String(iteration),
        };
        reportError(error, observabilityConfig(env, SERVICE), request, rid, {
          capture: deps.capture,
          waitUntil: deps.waitUntil,
          context,
        });
        send("data: " + pyJson({
          type: "error",
          error: { code: "INTERNAL", message: "internal error", details: null },
        }) + "\n\n");
      }
      release();
      try { controller.close(); }
      catch { ignored("the client has hung up already"); }
    },
    cancel() { open = false; release(); },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
      "x-request-id": rid,
    },
  });
};

const objectOf = (value: unknown): Row => {
  let payload = value;
  if (typeof payload === "string") {
    try { payload = JSON.parse(payload); } catch { payload = {}; }
  }
  return (payload && typeof payload === "object") ? rowOf(Object.entries(payload)) : {};
};

const payloadOf = (row: Row): Row => objectOf(row.payload);

// The card rows the AI service stores with their A2UI surface under `a2ui`, one per version
// (services/ai/src/app/domain/a2ui.py `surfaces`).
const CARD_KINDS = new Set(["approval", "choice", "plan", "paper", "todo", "diff", "fit", "result"]);

/** The A2UI version a request names with A2UI-Version: 1.0, else v0.9.1 (also when absent or unknown). */
const a2uiVersion = (request: Request): string => (request.headers.get("a2ui-version")?.trim() === "1.0" ? "1.0" : "v0.9.1");

const surfaceOf = (p: Row, version: string): Row | undefined => {
  const surface = objectOf(objectOf(p.a2ui)[version]);
  return Array.isArray(surface.messages) ? surface : undefined;
};

// A bot stream promises a phase on every status. A row without one was stored
// before phases, or by a run of the AI service that does not write them yet.
// A card row without a surface is one no client draws, such as a gate the server answered itself.
const hidden = (type: unknown, p: Row, bot: boolean, version: string): boolean => {
  if (type === "status") {return bot && (p.phase === null || p.phase === undefined);}
  if (typeof type === "string" && CARD_KINDS.has(type)) {return surfaceOf(p, version) === undefined;}
  if (type !== "file") {return false;}
  const name = String(p.name ?? p.fileName ?? "");
  const mime = String(p.mime ?? p.mimeType ?? "");
  return name.toLowerCase().endsWith(".md") || mime.toLowerCase() === "text/markdown";
};

const STATUS_FIELDS = ["phase", "since", "ahead", "for", "cardId"];

const frameOf = (row: Row, p: Row, version: string) => {
  if (row.type === "token") {return { type: "token", text: String(p.text ?? "") };}
  if (row.type === "status") {
    const fields = STATUS_FIELDS.flatMap((field): Array<[string, DbValue]> => (p[field] !== null && p[field] !== undefined ? [[field, p[field]]] : []));
    return { type: "status", text: String(p.text ?? ""), ...rowOf(fields) };
  }
  if (row.type === "error") {return { type: "error", error: p.error ?? {} };}
  if (row.type === "done") {
    const sources = Array.isArray(p.sources) && p.sources.length ? { sources: p.sources } : {};
    return p.awaiting ? { type: "done", operation: p.operation ?? null, awaiting: p.awaiting, ...sources } : { type: "done", operation: p.operation ?? null, ...sources };
  }
  if (row.type === "cancelled") {return { type: "cancelled", resumable: p.resumable === true };}
  const surface = surfaceOf(p, version);
  if (surface && typeof row.type === "string" && CARD_KINDS.has(row.type)) {
    return { type: "a2ui", kind: row.type, surfaceId: surface.surfaceId ?? null, messages: surface.messages };
  }
  return { type: row.type, ...p };
};

/** `turn` is the job id: opaque to a client and equal for every frame of one run. */
const sseFrame = (row: Row, p: Row, turn: string, version: string): string => {
  const seq = Number(row.id);
  const body = { ...frameOf(row, p, version), seq, at: formatJsonTimestamp(row.created_at), turn };
  return `id: ${seq}\ndata: ${pyJson(body)}\n\n`;
};
