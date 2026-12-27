import type { Row } from "../db.ts";
import type { JsonObject } from "../json.ts";
import { one, query, withCalendar } from "../db.ts";
import { HttpError, asBool, data, fieldError, noContent, requireUuid } from "../http.ts";
import { enqueueIngestAfterSave } from "../jobs/ingest.ts";
import { pageOf, ts } from "../page.ts";
import { encodeCursor } from "../time.ts";
import type { Ctx } from "../types.ts";
import { DEADLINE_EVENT_COLS, ON_DEADLINE_EVENT, deadlineEventSelect } from "./calendar.ts";
import { archiveDoc, unarchiveDoc } from "./documents.ts";
import { softDeleteLink, undeleteLink } from "./me.ts";
import { CITING_EVIDENCE, refuseCited } from "./sources.ts";
import { botRef, resolveBot } from "./bot-resolve.ts";
import { companyStays } from "./recruiting-shared.ts";

const KIND_NAMES = ["file", "document", "posting", "link"] as const;
type Kind = (typeof KIND_NAMES)[number];
const SECTION_NAMES = ["doc", "bookmark", "link"] as const;
type Section = (typeof SECTION_NAMES)[number];
type Dto = JsonObject;

/** Rows per section on the 전체 tab, as the Materials board previews them. */
const PREVIEW: Record<Section, number> = { doc: 4, bookmark: 3, link: 3 };
const LIMIT_DEFAULT = 20;
const Q_MAX = 200;

/**
 * A kind of material. In every fragment `x` is the kind's row, $1 the caller, $2 the search text or
 * null, $3 a bot of the caller or null, $4 a conversation of the caller or null. `live` is the
 * caller's rows the app lists. A deleted material is kept 30 days in its kind's own deleted state,
 * which the retention purge erases: an archived document, a soft-deleted link, and a file or
 * bookmark moved into material_bin.
 */
type KindRule = {
  section: Section;
  from: string;
  live: string;
  /** The sort key, newest first: the time the material was saved, or a document's last edit. */
  at: string;
  search: Array<string>;
  /** The bot that made it. Bookmarks and links are the user's own. */
  maker: string | null;
  cols: string;
  dto: (row: Row) => Dto;
  /** Puts a live material into its deleted state. False when the caller has no such live material. */
  remove: (ctx: Ctx, id: string) => Promise<boolean>;
  /** Finds the caller's material $2 in its deleted state. */
  kept: string;
  /** Brings a deleted material back. A material that is live already stays as it is. */
  restore: (ctx: Ctx, id: string) => Promise<void>;
};

const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");

const textOrNull = (value: unknown): string | null => ((value === null || value === undefined) ? null : String(value));
const numberOrNull = (value: unknown): number | null => ((value === null || value === undefined) ? null : Number(value));
const makerOf = (row: Row): Dto | null => ((row.bot_id === null || row.bot_id === undefined) ? null : botRef(row));

// The host lets the app mark a LinkedIn link. LinkedIn is not one of the five kinds a link is saved with.
const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

const changed = async (ctx: Ctx, sql: string, params: Array<unknown>): Promise<boolean> =>
  (await query(ctx.deps.query, sql, params)).rows.length > 0;

// Markdown files are the resume flow's working notes, kept off every list the user sees.
const FILE_LIVE = "x.user_id = $1 AND lower(x.file_name) NOT LIKE '%.md' AND lower(x.mime_type) <> 'text/markdown'";

// The lock makes the second of two deletes at once wait for the first and then find no live file.
// Unlocked, both bin the file and the second fails on the bin's key. The profile's pin goes with the
// row (ON DELETE SET NULL), so the snapshot remembers it for the restore.
const BIN_FILE = `WITH src AS (SELECT x.* FROM sources x WHERE ${FILE_LIVE} AND x.id = $2 FOR UPDATE),
  ${CITING_EVIDENCE},
  binned AS (
    INSERT INTO material_bin (user_id, kind, id, deleted_at, snapshot)
    SELECT src.user_id, 'file', src.id, $3::timestamptz, to_jsonb(src) || jsonb_build_object('resume_pinned',
      EXISTS (SELECT 1 FROM profiles p WHERE p.user_id = src.user_id AND p.resume_source_id = src.id))
    FROM src, used WHERE used.n = 0
    RETURNING id),
  gone AS (DELETE FROM sources s USING binned WHERE s.id = binned.id RETURNING s.id)
  SELECT (SELECT count(*) FROM src)::int AS found, (SELECT n FROM used) AS used, (SELECT count(*) FROM gone)::int AS deleted`;

const UNBIN_FILE = `WITH back AS (DELETE FROM material_bin WHERE user_id = $1 AND kind = 'file' AND id = $2 RETURNING snapshot),
  put AS (
    INSERT INTO sources SELECT (jsonb_populate_record(NULL::sources, back.snapshot || jsonb_build_object('created_by_bot_id', b.id))).*
    FROM back LEFT JOIN bots b ON b.id = (back.snapshot->>'created_by_bot_id')::uuid
    RETURNING id),
  pinned AS (UPDATE profiles p SET resume_source_id = put.id FROM put, back
    WHERE p.user_id = $1 AND p.resume_source_id IS NULL AND (back.snapshot->>'resume_pinned')::boolean)
  SELECT id FROM put`;

const POSTING_LIVE = "k.user_id = $1 AND x.status <> 'DRAFT'";

// A posting bookmarked again after a delete and deleted once more replaces its earlier snapshot.
const binBookmark = (calendar: boolean): string => `WITH gone AS (
    DELETE FROM bookmarks k USING job_postings x WHERE x.id = k.posting_id AND ${POSTING_LIVE} AND k.posting_id = $2 RETURNING k.*)${calendar ? `,
  cal AS (DELETE FROM calendar_events e USING gone WHERE e.user_id = gone.user_id AND e.posting_id = gone.posting_id AND e.application_id IS NULL)` : ""}
  INSERT INTO material_bin (user_id, kind, id, deleted_at, snapshot)
  SELECT gone.user_id, 'posting', gone.posting_id, $3::timestamptz, to_jsonb(gone) FROM gone
  ON CONFLICT (user_id, kind, id) DO UPDATE SET deleted_at = EXCLUDED.deleted_at, snapshot = EXCLUDED.snapshot
  RETURNING id`;

const REBOOKMARK = `INSERT INTO bookmarks SELECT (jsonb_populate_record(NULL::bookmarks, back.snapshot)).*
  FROM back JOIN job_postings x ON x.id = $2
  ON CONFLICT (user_id, posting_id) DO NOTHING`;

const unbinBookmark = (calendar: boolean): string => `WITH back AS (DELETE FROM material_bin WHERE user_id = $1 AND kind = 'posting' AND id = $2 RETURNING snapshot)${calendar ? `,
  bk AS (${REBOOKMARK} RETURNING user_id, posting_id)
  INSERT INTO calendar_events (${DEADLINE_EVENT_COLS})
  ${deadlineEventSelect("bk.user_id", "NULL::uuid", "now()")}
  FROM bk JOIN job_postings p ON p.id = bk.posting_id WHERE p.deadline >= (now() AT TIME ZONE 'Asia/Seoul')::date FOR SHARE OF p
  ${ON_DEADLINE_EVENT} DO NOTHING` : `
  ${REBOOKMARK}`}`;

const KINDS: Record<Kind, KindRule> = {
  file: {
    section: "doc",
    from: "sources x",
    live: FILE_LIVE,
    at: "x.created_at",
    search: ["x.file_name"],
    maker: "x.created_by_bot_id",
    cols: "x.file_name AS title, x.mime_type, x.size, x.page_count, x.origin, x.original_removed, to_jsonb(x)->'masked_kinds' AS masked_kinds",
    dto: (row) => ({
      kind: "file", id: String(row.id), title: String(row.title), mimeType: String(row.mime_type), size: Number(row.size),
      pageCount: numberOrNull(row.page_count), origin: String(row.origin), createdBy: makerOf(row), updatedAt: ts(row.at),
      originalRemovedReason: textOrNull(row.original_removed),
      maskedKinds: Array.isArray(row.masked_kinds) ? row.masked_kinds.map(String) : [],
    }),
    remove: async (ctx, id) => {
      const row = await one(ctx.deps.query, BIN_FILE, [ctx.user.id, id, ctx.now.toISOString()]);
      if (!Number(row?.found)) {return false;}
      refuseCited(row?.used);
      return Number(row?.deleted) > 0;
    },
    kept: "SELECT 1 FROM material_bin WHERE user_id = $1 AND kind = 'file' AND id = $2",
    // Its search nodes went with the row, so the file is read again.
    restore: async (ctx, id) => {
      if (await changed(ctx, UNBIN_FILE, [ctx.user.id, id])) {await enqueueIngestAfterSave(ctx, { sourceId: id });}
    },
  },
  document: {
    section: "doc",
    from: "documents x LEFT JOIN applications a ON a.id = x.application_id LEFT JOIN job_postings p ON p.id = x.posting_id LEFT JOIN jobs j ON j.id = x.job_id",
    live: "x.user_id = $1 AND x.status <> 'ARCHIVED'",
    at: "x.updated_at",
    search: ["x.title", "a.company"],
    maker: "x.created_by_bot_id",
    cols: "x.title, x.kind AS doc_kind, x.base_document_id, COALESCE(p.title, j.title) AS posting_title",
    dto: (row) => ({
      kind: "document", id: String(row.id), title: String(row.title), docKind: String(row.doc_kind ?? ""), origin: "AI",
      createdBy: makerOf(row), updatedAt: ts(row.at), baseDocumentId: textOrNull(row.base_document_id),
      postingTitle: textOrNull(row.posting_title),
    }),
    remove: (ctx, id) => archiveDoc(ctx, id, null),
    kept: "SELECT 1 FROM documents WHERE user_id = $1 AND id = $2 AND status = 'ARCHIVED'",
    restore: async (ctx, id) => {
      await unarchiveDoc(ctx, id, null);
    },
  },
  posting: {
    section: "bookmark",
    from: "bookmarks k JOIN job_postings x ON x.id = k.posting_id",
    live: POSTING_LIVE,
    at: "k.created_at",
    search: ["x.company", "x.title"],
    maker: null,
    cols: `x.title, x.company, x.deadline::text AS deadline, NOT (x.status = 'OPEN' AND x.closed_at IS NULL AND ${companyStays("x.company_id")}) AS closed,
      x.career_min, x.career_max, x.employment_type, x.location`,
    dto: (row) => ({
      kind: "posting", id: String(row.id), title: String(row.title), company: String(row.company), deadline: textOrNull(row.deadline),
      closed: asBool(row.closed), careerMin: numberOrNull(row.career_min), careerMax: numberOrNull(row.career_max),
      employmentType: textOrNull(row.employment_type), location: textOrNull(row.location), bookmarkedAt: ts(row.at),
    }),
    remove: (ctx, id) => withCalendar((calendar) => changed(ctx, binBookmark(calendar), [ctx.user.id, id, ctx.now.toISOString()])),
    kept: "SELECT 1 FROM material_bin WHERE user_id = $1 AND kind = 'posting' AND id = $2",
    restore: async (ctx, id) => {
      await withCalendar((calendar) => query(ctx.deps.query, unbinBookmark(calendar), [ctx.user.id, id]));
    },
  },
  link: {
    section: "link",
    from: "user_links x",
    live: "x.user_id = $1 AND x.deleted_at IS NULL",
    at: "x.created_at",
    search: ["x.title", "x.url"],
    maker: null,
    cols: "COALESCE(NULLIF(x.title, ''), x.url) AS title, x.url, x.kind AS link_kind, x.last_checked_at, x.last_check_ok",
    dto: (row) => ({
      kind: "link", id: String(row.id), title: String(row.title), url: String(row.url), host: hostOf(String(row.url)),
      linkKind: String(row.link_kind), addedAt: ts(row.at), lastCheckedAt: ts(row.last_checked_at),
      lastCheckOk: (row.last_check_ok === null || row.last_check_ok === undefined) ? null : asBool(row.last_check_ok),
    }),
    remove: softDeleteLink,
    kept: "SELECT 1 FROM user_links WHERE user_id = $1 AND id = $2 AND deleted_at IS NOT NULL",
    restore: async (ctx, id) => {
      await undeleteLink(ctx, id);
    },
  },
};

const kindsOf = (section: Section): Array<Kind> => KIND_NAMES.filter((kind) => KINDS[kind].section === section);

// What bot $3's chat attached, and what conversation $4's messages attached, read once per
// statement. A probe per material walked the whole thread for each one: 0.4 s for 300 materials and a
// 2,000-message thread.
const ATTACHED = `WITH attached AS MATERIALIZED (
    SELECT a->>'kind' AS kind, a->>'id' AS id
    FROM conversations c JOIN messages m ON m.conversation_id = c.id
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m.attachments) = 'array' THEN m.attachments END) a
    WHERE c.bot_id = $3 AND m.attachments <> '[]'::jsonb),
attached_c AS MATERIALIZED (
    SELECT a->>'kind' AS kind, a->>'id' AS id
    FROM messages m
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m.attachments) = 'array' THEN m.attachments END) a
    WHERE m.conversation_id = $4::uuid AND m.attachments <> '[]'::jsonb)`;

/**
 * The caller's live materials of a kind that match the search, belong to the bot (made by it or
 * attached in its chat), and are in the conversation: a link saved there or a material its messages
 * attached.
 */
const matching = (kind: Kind): string => {
  const rule = KINDS[kind];
  const found = rule.search.map((col) => `strpos(lower(${col}), lower($2)) > 0`).join(" OR ");
  const attached = `x.id::text IN (SELECT id FROM attached WHERE kind = '${kind}')`;
  const ofBot = rule.maker ? `${rule.maker} = $3 OR ${attached}` : attached;
  const inConversation = `x.id::text IN (SELECT id FROM attached_c WHERE kind = '${kind}')`;
  const inConv = kind === "link" ? `x.conversation_id = $4::uuid OR ${inConversation}` : inConversation;
  return `${rule.live} AND ($2::text IS NULL OR ${found}) AND ($3::uuid IS NULL OR ${ofBot}) AND ($4::uuid IS NULL OR ${inConv})`;
};

const COUNTS = `${ATTACHED} SELECT ${SECTION_NAMES.map((section) =>
  `(${kindsOf(section).map((kind) => `(SELECT count(*) FROM ${KINDS[kind].from} WHERE ${matching(kind)})`).join(" + ")})::int AS ${section}`).join(", ")}`;

// $4 is the conversation, $5 and $6 are the cursor, $7 the row count.
const PAGE = Object.fromEntries(SECTION_NAMES.map((section) => [section,
  `${ATTACHED} SELECT kind, id, at FROM (${kindsOf(section).map((kind) =>
    `SELECT '${kind}' AS kind, x.id, ${KINDS[kind].at} AS at FROM ${KINDS[kind].from} WHERE ${matching(kind)}`).join(" UNION ALL ")}) m
   WHERE $5::timestamptz IS NULL OR (m.at, m.id) < ($5::timestamptz, $6::uuid)
   ORDER BY m.at DESC, m.id DESC LIMIT $7`]));

const ROWS = Object.fromEntries(KIND_NAMES.map((kind) => {
  const { from, live, at, cols, maker } = KINDS[kind];
  const madeBy = maker ? `, cb.id AS bot_id, cb.kind, cb.display_name, cb.color FROM ${from} LEFT JOIN bots cb ON cb.id = ${maker} AND cb.deleted_at IS NULL` : ` FROM ${from}`;
  return [kind, `SELECT x.id, ${at} AS at, ${cols}${madeBy} WHERE ${live} AND x.id = ANY($2::uuid[])`];
}));

// The containment goes first, through the GIN index. Left to the planner, it walked every thread of the
// caller instead: 19 ms against 0.4 ms for 31 bots of 2,000 messages.
const USED_BY = `WITH hits AS MATERIALIZED (
    SELECT m.conversation_id, m.created_at FROM messages m
    WHERE m.attachments @> jsonb_build_array(jsonb_build_object('kind', $2::text, 'id', $3::text)) AND m.user_id = $1)
  SELECT b.id AS bot_id, b.kind, b.display_name, b.color
  FROM hits h JOIN conversations c ON c.id = h.conversation_id JOIN bots b ON b.id = c.bot_id
  WHERE b.user_id = $1 AND b.deleted_at IS NULL
  GROUP BY b.id, b.kind, b.display_name, b.color
  ORDER BY max(h.created_at) DESC, b.id`;

/** The caller's live materials of one kind, as DTOs in the order of `ids`. One that is gone is left out. */
const materialsOf = async (ctx: Ctx, kind: Kind, ids: Array<string>): Promise<Array<Dto>> => {
  if (ids.length === 0) {return [];}
  const rows = await query(ctx.deps.query, ROWS[kind], [ctx.user.id, ids]);
  const byId = new Map<string, Dto>(rows.rows.map((row) => [String(row.id), KINDS[kind].dto(row)]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row === undefined ? [] : [row];
  });
};

type Filter = [userId: string, q: string | null, botId: string | null, conversationId: string | null];

const countsOf = async (ctx: Ctx, filter: Filter) => {
  const row = await one(ctx.deps.query, COUNTS, filter);
  return Object.fromEntries(SECTION_NAMES.map((section) => [section, Number(row?.[section] ?? 0)]));
};

/** Materials made by the bot or attached in its chat. The profile's number equals the count of its materials list. */
export const materialCountOf = async (ctx: Ctx, botId: string): Promise<number> => {
  const counts = await countsOf(ctx, [ctx.user.id, null, botId, null]);
  return counts.doc + counts.bookmark + counts.link;
};

type Cursor = { createdAt: string; id: string } | null;

/** Up to `limit` materials of a section after the cursor, newest first, and the cursor of the next page. */
const sectionPage = async (ctx: Ctx, section: Section, filter: Filter, cursor: Cursor, limit: number) => {
  const keys = (await query(ctx.deps.query, PAGE[section], [...filter, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1])).rows;
  const shown = keys.slice(0, limit);
  const loaded = await Promise.all(kindsOf(section).map((kind) =>
    materialsOf(ctx, kind, shown.filter((key) => key.kind === kind).map((key) => String(key.id)))));
  const byKey = new Map(loaded.flat().map((material) => [`${material.kind}:${material.id}`, material]));
  const last = shown.at(-1);
  return {
    items: shown.flatMap((key) => byKey.get(`${key.kind}:${key.id}`) ?? []),
    nextCursor: keys.length > limit && last ? encodeCursor(last.at, String(last.id)) : null,
  };
};

const listMaterials = async (ctx: Ctx): Promise<Response> => {
  const params = ctx.url.searchParams;
  const tab = params.get("tab") ?? "all";
  const sections = tab === "all" ? [...SECTION_NAMES] : SECTION_NAMES.filter((name) => name === tab);
  if (sections.length === 0) {throw fieldError("tab", `must be all or one of ${SECTION_NAMES.join(", ")}`);}
  const q = (params.get("q") ?? "").trim();
  if (Array.from(q).length > Q_MAX) {throw fieldError("q", `must be at most ${Q_MAX} characters`);}
  const page = pageOf(ctx.url);
  const botRaw = params.get("bot");
  const botId = (botRaw === null || botRaw === undefined) ? null : String((await resolveBot(ctx, botRaw)).id);
  const conversationRaw = params.get("conversation");
  let conversationId: string | null = null;
  if (conversationRaw !== null && conversationRaw !== undefined) {
    conversationId = requireUuid(conversationRaw, "conversation");
    const owned = await one(ctx.deps.query, "SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2", [conversationId, ctx.user.id]);
    if (!owned) {throw new HttpError(404, "NOT_FOUND", "conversation not found");}
  }
  const filter: Filter = [ctx.user.id, q || null, botId, conversationId];
  const limit = params.has("limit") ? page.limit : LIMIT_DEFAULT;
  const [counts, ...pages] = await Promise.all([
    countsOf(ctx, filter),
    ...sections.map(async (section) => {
      if (tab !== "all") {return { section, ...await sectionPage(ctx, section, filter, page.cursor, limit) };}
      const preview = await sectionPage(ctx, section, filter, null, PREVIEW[section]);
      return { section, items: preview.items, nextCursor: null };
    }),
  ]);
  return data(200, { counts, sections: pages }, ctx.rid);
};

const kindOf = (raw: string): Kind => {
  const kind = KIND_NAMES.find((name) => name === raw);
  if (!kind) {throw notFound();}
  return kind;
};

const getMaterial = async (ctx: Ctx, kindRaw: string, idRaw: string): Promise<Response> => {
  const kind = kindOf(kindRaw);
  const id = requireUuid(idRaw, "id");
  const [material] = await materialsOf(ctx, kind, [id]);
  if (!material) {throw notFound();}
  const createdBy = material.createdBy;
  const maker: Dto | null = typeof createdBy === "object" && createdBy !== null ? Object.fromEntries(Object.entries(createdBy)) : null;
  const used = (await query(ctx.deps.query, USED_BY, [ctx.user.id, kind, id])).rows.map(botRef);
  const usedBy = maker ? [maker, ...used.filter((bot) => bot.id !== maker.id)] : used;
  return data(200, { ...material, usedBy }, ctx.rid);
};

// A repeat, or the second of two at once, finds the material deleted already: it answers as the first did
// and changes nothing, so a double tap does not show an error for a delete that worked.
const deleteMaterial = async (ctx: Ctx, kindRaw: string, idRaw: string): Promise<Response> => {
  const kind = kindOf(kindRaw);
  const id = requireUuid(idRaw, "id");
  if (!(await KINDS[kind].remove(ctx, id)) && !(await one(ctx.deps.query, KINDS[kind].kept, [ctx.user.id, id]))) {throw notFound();}
  return noContent(ctx.rid);
};

const restoreMaterial = async (ctx: Ctx, kindRaw: string, idRaw: string): Promise<Response> => {
  const kind = kindOf(kindRaw);
  const id = requireUuid(idRaw, "id");
  await KINDS[kind].restore(ctx, id);
  const [material] = await materialsOf(ctx, kind, [id]);
  if (!material) {throw notFound();}
  return data(200, material, ctx.rid);
};

export const dispatchMaterials = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === "/api/v1/materials") {return method === "GET" ? listMaterials(ctx) : null;}
  const m = path.match(/^\/api\/v1\/materials\/([^/]+)\/([^/]+)(\/restore)?$/);
  if (!m) {return null;}
  if (m[3]) {return method === "POST" ? restoreMaterial(ctx, m[1], m[2]) : null;}
  if (method === "GET") {return getMaterial(ctx, m[1], m[2]);}
  if (method === "DELETE") {return deleteMaterial(ctx, m[1], m[2]);}
  return null;
};
