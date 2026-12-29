import { strictBody } from "../body.ts";
import { objectKeyOf, readFile } from "../files.ts";
import type { Query } from "../db.ts";
import { one, query } from "../db.ts";
import { searchFields } from "../hangul.ts";
import { blocksOf, computeQuality } from "../document-content.ts";
import type { Block } from "../document-content.ts";
import { HttpError, data, fieldError, requireUuid } from "../http.ts";
import { enqueueIngest } from "../jobs/ingest.ts";
import { ts } from "../page.ts";
import { requestLang, said } from "../reply-lang.ts";
import { httpsUrl, unprocessable } from "./recruiting-shared.ts";
import type { Ctx } from "../types.ts";
import {
  DOC_COLS, VERSION_COLS, nil, notFound, conflict, rejectArchived, loadMutable, loadVersion, failedUpdate,
} from "./document-rows.ts";
import type { Row } from "./document-rows.ts";

type Values = Awaited<ReturnType<typeof strictBody>>["values"];
const clip = (value: string, max: number): string => {
  const points = Array.from(value);
  return points.length <= max ? value : points.slice(0, max).join("");
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

type DocNode = { type?: unknown; text?: unknown; content?: unknown };
type SectionName = "intro" | "careers" | "skills" | "links" | "headline" | "skip";

const nodeText = (node: DocNode): string => {
  const own = typeof node.text === "string" ? node.text : "";
  const nested = Array.isArray(node.content) ? node.content.map((child: unknown) => (typeof child === "object" && child !== null ? nodeText(child) : "")).join("") : "";
  return own + nested;
};

const sectionLines = (content: unknown): Array<{ heading: boolean; text: string }> => {
  const lines: Array<{ heading: boolean; text: string }> = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") {return;}
    if (Array.isArray(node)) {
      for (const child of node) {visit(child);}
      return;
    }
    const typed = node as DocNode;
    const type = typeof typed.type === "string" ? typed.type : "";
    if (type === "heading" || type === "paragraph" || type === "listItem") {
      lines.push({ heading: type === "heading", text: nodeText(typed).trim() });
      return;
    }
    if (Array.isArray(typed.content)) {for (const child of typed.content) {visit(child);}}
  };
  visit(content);
  return lines;
};

const sectionName = (label: string): SectionName => {
  const key = label.trim().replace(/[:：]\s*$/, "").toLowerCase();
  if (key === "소개" || key === "intro") {return "intro";}
  if (key === "경력" || key === "careers" || key === "career") {return "careers";}
  if (key === "기술" || key === "기술 스택" || key === "skills" || key === "skill") {return "skills";}
  if (key === "링크" || key === "links" || key === "link") {return "links";}
  if (key === "한 줄" || key === "헤드라인" || key === "headline") {return "headline";}
  // shortcut: projects and education have no profile column, drop them until a migration adds one.
  return "skip";
};

const careerOf = (line: string): { company: string; role: string; startedOn: string | null; endedOn: string | null; description: string } | null => {
  const parts = line.split("|").map((part) => part.trim());
  if (parts.length >= 2 && parts[0] && parts[1]) {
    return {
      company: clip(parts[0], 200),
      role: clip(parts[1], 200),
      startedOn: DATE.test(parts[2] ?? "") ? parts[2] : null,
      endedOn: DATE.test(parts[3] ?? "") ? parts[3] : null,
      description: clip(parts[4] ?? "", 500),
    };
  }
  const name = clip(line.trim(), 200);
  if (!name) {return null;}
  return { company: name, role: name, startedOn: null, endedOn: null, description: "" };
};

const linkKind = (url: string): string => {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return "other"; }
  if (host === "github.com" || host.endsWith(".github.com")) {return "github";}
  if (/(^|\.)((velog\.io)|(tistory\.com)|(medium\.com)|(blogspot\.com)|(brunch\.co\.kr))$/.test(host)) {return "blog";}
  if (/(^|\.)((notion\.site)|(notion\.so)|(behance\.net)|(dribbble\.com))$/.test(host)) {return "portfolio";}
  return "other";
};

const linkOf = (line: string): { id: string; kind: string; url: string; title: string } | null => {
  const parts = line.split("|").map((part) => part.trim()).filter(Boolean);
  const url = clip((parts.length >= 2 ? parts.at(-1) : parts[0]) ?? "", 2000);
  if (!httpsUrl(url)) {return null;}
  const title = parts.length >= 2 ? parts.slice(0, -1).join(" | ") : "";
  return { id: crypto.randomUUID(), kind: linkKind(url), url, title: clip(title, 300) };
};

type ProfileLink = { id: string; kind: string; url: string; title: string };
type ProfileSections = {
  headline: string; intro: string; careers: Array<unknown>; skills: Array<string>; links: Array<ProfileLink>;
  replaceLinks: boolean; replaceCareers: boolean; replaceSkills: boolean; replaceIntro: boolean;
};

const sectionsFrom = (content: unknown, blocks: unknown): ProfileSections => {
  const lines = sectionLines(content);
  const sawHeading = lines.some((line) => line.heading);
  const buckets: Record<Exclude<SectionName, "skip">, Array<string>> = { intro: [], careers: [], skills: [], links: [], headline: [] };
  let current: SectionName = "skip";
  let headed = false;
  for (const line of lines) {
    if (line.heading) {
      headed = true;
      current = sectionName(line.text);
      continue;
    }
    const text = line.text.replace(/^•\s*/, "").trim();
    if (!text) {continue;}
    if (!headed) {buckets.intro.push(text);}
    else if (current !== "skip") {buckets[current].push(text);}
  }
  const introLines = sawHeading ? buckets.intro : blocksOf(blocks).map((block) => block.text).filter(Boolean);
  // A square-bracket hint is not a skill. A link [text](url) stays, because "]" is followed by "(".
  const skills = buckets.skills.flatMap((line) => line.replaceAll(/\[[^\]]*\](?!\()/g, "").split(/[,·、]/)).map((item) => clip(item.trim(), 40)).filter(Boolean).slice(0, 50);
  return {
    headline: buckets.headline.join("\n"),
    intro: introLines.join("\n"),
    careers: buckets.careers.map(careerOf).filter((career) => career !== null).slice(0, 30),
    skills,
    links: buckets.links.map(linkOf).filter((link) => link !== null),
    replaceLinks: lines.some((line) => line.heading && sectionName(line.text) === "links"),
    replaceCareers: lines.some((line) => line.heading && sectionName(line.text) === "careers"),
    replaceSkills: lines.some((line) => line.heading && sectionName(line.text) === "skills"),
    replaceIntro: lines.some((line) => line.heading && sectionName(line.text) === "intro") || (!sawHeading && introLines.length > 0),
  };
};

const REPLACE_PROFILE = `WITH replaced AS (
  INSERT INTO profiles (user_id, headline, intro, careers, skills, search_text, search_choseong, search_jamo, created_at, updated_at)
  VALUES ($1::uuid, $2::text, $3::text, $4::jsonb, $5::jsonb, $6::text, $7::text, $8::text, $9::timestamptz, $9::timestamptz)
  ON CONFLICT (user_id) DO UPDATE SET
    headline = CASE WHEN $15::boolean THEN EXCLUDED.headline ELSE profiles.headline END,
    intro = CASE WHEN $14::boolean THEN EXCLUDED.intro ELSE profiles.intro END,
    careers = CASE WHEN $12::boolean THEN EXCLUDED.careers ELSE profiles.careers END,
    skills = CASE WHEN $13::boolean THEN EXCLUDED.skills ELSE profiles.skills END,
    search_text = EXCLUDED.search_text,
    search_choseong = EXCLUDED.search_choseong,
    search_jamo = EXCLUDED.search_jamo,
    updated_at = GREATEST(EXCLUDED.updated_at, profiles.updated_at + interval '1 millisecond')
  RETURNING user_id
), cleared AS (
  DELETE FROM user_links
  WHERE user_id = (SELECT user_id FROM replaced) AND $10::boolean
  RETURNING id
)
INSERT INTO user_links (id, user_id, kind, url, title, status, fit_count, ai_read, created_at)
SELECT link.id::uuid, replaced.user_id, link.kind, link.url, link.title, 'READ', 0, false, $9::timestamptz
FROM replaced
JOIN jsonb_to_recordset($11::jsonb) AS link(id text, kind text, url text, title text) ON $10::boolean`;

/** Locks the profile row and reads what the search words are made of. A new profile stores everything it is given. */
const lockedSearchBasis = async (q: Query, userId: string): Promise<Row | null> => {
  await query(q, "SELECT 1 FROM profiles WHERE user_id = $1 FOR UPDATE", [userId]);
  return one(q, "SELECT u.display_name, p.headline, p.skills FROM profiles p JOIN users u ON u.id = p.user_id WHERE p.user_id = $1", [userId]);
};

const PROFILE_SECTIONS = ["headline", "intro", "careers", "skills", "links"];

const sectionsOf = (value: unknown): Array<string> => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {throw unprocessable("sections", "unsupported section");}
  const out: Array<string> = [];
  for (const item of value) {
    if (typeof item !== "string" || !PROFILE_SECTIONS.includes(item)) {throw unprocessable("sections", "unsupported section");}
    if (!out.includes(item)) {out.push(item);}
  }
  return out;
};

const copyOntoBaseProfile = async (ctx: Ctx, doc: Row, id: string, sections: Array<string> | null): Promise<{ documentId: string; profileUserId: string; applied: Array<string> }> => {
  const nowIso = ctx.now.toISOString();
  const empty: ProfileSections = { headline: "", intro: "", careers: [], skills: [], links: [], replaceLinks: false, replaceCareers: false, replaceSkills: false, replaceIntro: false };
  const version = nil(doc.latest_version_id) ? null : await loadVersion(ctx, id, String(doc.latest_version_id));
  const parsed = version === null ? empty : sectionsFrom(version.content, version.blocks);
  const allow = (key: string): boolean => sections === null || sections.includes(key);
  const replaceLinks = parsed.replaceLinks && allow("links");
  const replaceCareers = parsed.replaceCareers && allow("careers");
  const replaceSkills = parsed.replaceSkills && allow("skills");
  const replaceIntro = parsed.replaceIntro && allow("intro");
  const replaceHeadline = allow("headline");
  const applied = PROFILE_SECTIONS.filter((key) => (
    key === "headline" ? replaceHeadline
      : key === "intro" ? replaceIntro
        : key === "careers" ? replaceCareers
          : key === "skills" ? replaceSkills
            : replaceLinks
  ));
  if (!applied.length) {return { documentId: id, profileUserId: ctx.user.id, applied };}
  const headline = clip(parsed.headline || String(doc.title), 120);
  const intro = clip(parsed.intro, 2000);
  const write = async (q: Query): Promise<void> => {
    const stored = await lockedSearchBasis(q, ctx.user.id);
    const storedSkills = Array.isArray(stored?.skills) ? stored.skills.map(String) : [];
    const fields = searchFields([
      String(stored?.display_name ?? ctx.user.displayName),
      replaceHeadline || !stored ? headline : String(stored.headline ?? ""),
      (replaceSkills || !stored ? parsed.skills : storedSkills).join(" "),
    ].join(" "));
    await query(q, REPLACE_PROFILE, [
      ctx.user.id, headline, intro, JSON.stringify(parsed.careers), JSON.stringify(parsed.skills),
      fields.text, fields.choseong, fields.jamo, nowIso, replaceLinks, JSON.stringify(parsed.links),
      replaceCareers, replaceSkills, replaceIntro, replaceHeadline,
    ]);
  };
  await (ctx.deps.transaction ? ctx.deps.transaction(write) : write(ctx.deps.query));
  return { documentId: id, profileUserId: ctx.user.id, applied };
};

const TEXT_SOURCE = new Set(["text/plain", "text/markdown"]);

const sourceText = (value: Uint8Array | null): string => (value ? Buffer.from(value).toString("utf8") : "");

type ProfileDoc = { content: { type: "doc"; content: Array<unknown> }; blocks: Array<Block> };

const mdToDoc = (md: string): ProfileDoc => {
  const nodes: Array<unknown> = [];
  const blocks: Array<Block> = [];
  const add = (kind: string, extra: { level?: number }, text: string): void => {
    const bid = "block-" + (blocks.length + 1);
    nodes.push({ type: kind, attrs: { blockId: bid, ...extra }, content: [{ type: "text", text }] });
    blocks.push({ id: bid, text, evidenceRefs: [], claimStatus: "UNSUPPORTED" });
  };
  for (const raw of md.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line) {continue;}
    const heading = /^(#{1,4})\s+(.*)/.exec(line);
    const item = /^\s*[-*]\s+(.*)/.exec(line);
    if (heading) {add("heading", { level: heading[1].length }, heading[2]);}
    else if (item) {add("paragraph", {}, "• " + item[1]);}
    else {add("paragraph", {}, line);}
  }
  if (!nodes.length) {add("paragraph", {}, "");}
  return { content: { type: "doc", content: nodes }, blocks };
};

const insertProfileDocument = async (
  ctx: Ctx, title: string, version: { id: string; content: unknown; blocks: Array<Block> } | null,
): Promise<string> => {
  const now = ts(ctx.now);
  const docId = ctx.rowId ?? crypto.randomUUID();
  const versionId = version?.id ?? null;
  if (!version) {
    await query(ctx.deps.query,
      `INSERT INTO documents (${DOC_COLS}) VALUES ($1,$2,1,NULL,$3,$4,'SIMPLE','ko','DRAFT',NULL,NULL,$5,$5,NULL,NULL,NULL)`,
      [docId, ctx.user.id, title, "HUB_PROFILE", now]);
    return docId;
  }
  const quality = computeQuality(version.blocks);
  await query(ctx.deps.query,
    `WITH doc AS (
       INSERT INTO documents (${DOC_COLS}) VALUES ($1,$2,1,NULL,$3,$4,'SIMPLE','ko','DRAFT',$5,NULL,$6,$6,NULL,NULL,NULL)
       RETURNING id
     )
     INSERT INTO document_versions (${VERSION_COLS})
     SELECT $5, $2, doc.id, NULL, 1, $7::jsonb, $8::jsonb, 'source', $9::jsonb, $6 FROM doc`,
    [docId, ctx.user.id, title, "HUB_PROFILE", versionId, now, JSON.stringify(version.content), JSON.stringify(version.blocks), JSON.stringify(quality)]);
  return docId;
};

const convertOwnedSource = async (ctx: Ctx, id: string): Promise<Response> => {
  const source = await one(ctx.deps.query,
    "SELECT id, file_name, mime_type, object_key, COALESCE(to_jsonb(sources)->>'text_quality', 'UNKNOWN') AS text_quality FROM sources WHERE id = $1 AND user_id = $2",
    [id, ctx.user.id]);
  if (!source) {throw notFound();}
  if (String(source.text_quality) === "UNREADABLE") {
    throw new HttpError(422, "UNREADABLE_SOURCE", "the source has no readable text",
      { field: "sourceId", textQuality: "UNREADABLE" });
  }
  const title = clip(String(source.file_name || said({ ko: "프로필", en: "Profile" }, requestLang(ctx))), 300);
  const mime = String(source.mime_type || "");
  if (TEXT_SOURCE.has(mime)) {
    const key = objectKeyOf(source.object_key);
    const built = mdToDoc(sourceText(key ? await readFile(ctx.env.FILES, key) : null));
    const documentId = await insertProfileDocument(ctx, title, { id: crypto.randomUUID(), ...built });
    return data(200, { target: "application", documentId, applicationId: null }, ctx.rid);
  }
  const documentId = await insertProfileDocument(ctx, title, null);
  // shortcut: pdf/docx shell has no version until the ingest job finishes, fill inline when the worker is in this process
  const { jobId } = await enqueueIngest(ctx, { sourceId: id, profileDocumentId: documentId });
  return data(202, { target: "application", documentId, jobId, applicationId: null }, ctx.rid);
};

const convertHubDocument = async (
  ctx: Ctx, id: string, doc: Row, target: string, values: Values, present: Set<string>,
): Promise<Response> => {
  if (String(doc.kind) !== "HUB_PROFILE") {throw fieldError("kind", "only a hub profile document can be converted");}
  if (target === "application") {
    if (!present.has("applicationId")) {return data(200, { target, documentId: id, applicationId: null }, ctx.rid);}
    if (!present.has("expectedRevision")) {throw fieldError("expectedRevision", "required");}
    const expected = Number(values.expectedRevision);
    if (Number(doc.revision) !== expected) {throw conflict(doc.revision);}
    const app = await one(ctx.deps.query, "SELECT id FROM applications WHERE id = $1 AND user_id = $2", [values.applicationId, ctx.user.id]);
    if (!app) {throw notFound();}
    const now = ts(ctx.now);
    const updated = await one(ctx.deps.query,
      "UPDATE documents SET application_id = $3, revision = revision + 1, updated_at = $4 WHERE id = $1 AND user_id = $2 AND revision = $5 RETURNING id",
      [id, ctx.user.id, values.applicationId, now, expected]);
    if (!updated) {await failedUpdate(ctx, "documents", id);}
    return data(200, { target, documentId: id, applicationId: String(values.applicationId) }, ctx.rid);
  }
  const copied = await copyOntoBaseProfile(ctx, doc, id, present.has("sections") ? sectionsOf(values.sections) : null);
  return data(200, { target, ...copied }, ctx.rid);
};

export const convertProfile = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values, present } = await strictBody(ctx.request, {
    target: { kind: "str" },
    applicationId: { kind: "uuid" },
    expectedRevision: { kind: "int" },
    sections: { kind: "any" },
  });
  const target = present.has("target") ? String(values.target) : "application";
  if (target !== "hub" && target !== "application") {throw fieldError("target", "must be hub or application");}
  if (present.has("sections") && target !== "hub") {throw unprocessable("sections", "unsupported section");}
  const doc = await one(ctx.deps.query, `SELECT ${DOC_COLS} FROM documents WHERE id = $1 AND user_id = $2`, [id, ctx.user.id]);
  rejectArchived(doc);
  if (doc) {return convertHubDocument(ctx, id, doc, target, values, present);}
  return convertOwnedSource(ctx, id);
};

export const setBaseProfile = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values, present } = await strictBody(ctx.request, { sections: { kind: "any" } });
  const doc = await loadMutable(ctx, id);
  if (String(doc.kind) !== "HUB_PROFILE") {throw fieldError("kind", "only a hub profile document can be the base profile");}
  return data(200, await copyOntoBaseProfile(ctx, doc, id, present.has("sections") ? sectionsOf(values.sections) : null), ctx.rid);
};
