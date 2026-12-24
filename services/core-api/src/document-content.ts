import { HttpError, fieldError } from "./http.ts";

/** TipTap document rules and edit helpers, ported from services/ai app/domain/content.py and document.py. */

export type EvidenceRef = { evidenceId: string; start: number; end: number };
export type Block = { id: string; text: string; evidenceRefs: Array<EvidenceRef>; claimStatus: string };
export type QualityIssue = { code: string; severity: string; blockId?: string; message: string };
export type Quality = {
  jobFit: number | null;
  evidenceFidelity: number | null;
  readability: number | null;
  ats: number | null;
  method: string;
  issues: Array<QualityIssue>;
};

type Json = string | number | boolean | null | Array<Json> | { [key: string]: Json };
type Node = { [key: string]: Json };

const ALLOWED = new Set(["doc", "paragraph", "heading", "bulletList", "orderedList", "listItem", "text"]);
const BLOCK_NODES = new Set(["paragraph", "heading", "listItem"]);

const plain = (message: string): HttpError => new HttpError(400, "VALIDATION_ERROR", message);
const isObject = (v: unknown): v is Node => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const children = (n: Node): Array<Node> => (Array.isArray(n.content) ? n.content.filter(isObject) : []);

/** Python `urlparse` checks from `_validate_url`. */
const validateUrl = (raw: string): void => {
  const scheme = raw.match(/^([A-Za-z][A-Za-z0-9+.-]*):/)?.[1].toLowerCase();
  if (scheme !== "http" && scheme !== "https") {throw plain("url must be http(s)");}
  const rest = raw.slice(scheme.length + 1);
  const netloc = rest.startsWith("//") ? rest.slice(2).split(/[/?#]/, 1)[0] : "";
  const at = netloc.lastIndexOf("@");
  if (at >= 0) {
    const [user, ...pass] = netloc.slice(0, at).split(":");
    if (user || pass.join(":")) {throw plain("url must not contain credentials");}
  }
  const hostPort = at >= 0 ? netloc.slice(at + 1) : netloc;
  const host = hostPort.startsWith("[") ? hostPort.slice(1, hostPort.indexOf("]")) : hostPort.split(":")[0];
  if (!host) {throw plain("url must have a host");}
};

export const nodeText = (n: Node): string => String(n.text ?? "") + children(n).map(nodeText).join("");

export type LineDiff = { unified: string; added: number; removed: number };

// shortcut: O(n*m) LCS, fine for document sizes (hundreds of blocks); swap for Myers if documents grow
export const lineDiff = (from: Array<string>, to: Array<string>): LineDiff => {
  const n = from.length;
  const m = to.length;
  const lcs: Array<Array<number>> = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = from[i] === to[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const lines: Array<string> = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (from[i] === to[j]) {lines.push(" " + from[i]); i++; j++;}
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) {lines.push("-" + from[i]); removed++; i++;}
    else {lines.push("+" + to[j]); added++; j++;}
  }
  while (i < n) {lines.push("-" + from[i]); removed++; i++;}
  while (j < m) {lines.push("+" + to[j]); added++; j++;}
  return { unified: lines.join("\n"), added, removed };
};

const walk = (n: Node, extracted: Map<string, string>, order: Array<string>): void => {
  const type = n.type;
  if (typeof type !== "string" || !ALLOWED.has(type)) {throw fieldError("content", "unsupported node type " + (type === null || type === undefined ? "None" : String(type)));}
  for (const m of Array.isArray(n.marks) ? n.marks.filter(isObject) : []) {
    if (m.type !== "link") {throw fieldError("content", "unsupported mark type " + (m.type === null || m.type === undefined ? "None" : String(m.type)));}
    const href = isObject(m.attrs) ? m.attrs.href : undefined;
    if (typeof href !== "string" || !href) {throw fieldError("content", "link mark requires href");}
    validateUrl(href);
  }
  if (BLOCK_NODES.has(type)) {
    const attrs = n.attrs;
    if (!isObject(attrs) || !attrs.blockId) {throw fieldError("content", `block node of type ${type} requires attrs.blockId`);}
    const bid = String(attrs.blockId);
    if (extracted.has(bid)) {throw fieldError("content", "duplicate blockId " + bid);}
    extracted.set(bid, nodeText(n));
    order.push(bid);
  }
  for (const c of children(n)) {walk(c, extracted, order);}
};

export const validateDocumentContent = (content: unknown, blocks: Array<Block>): void => {
  if (!isObject(content)) {throw plain("content must be valid TipTap JSON");}
  if (content.type !== "doc") {throw fieldError("content", "root node must be doc");}
  const extracted = new Map<string, string>();
  const order: Array<string> = [];
  walk(content, extracted, order);
  const seen = new Set<string>();
  for (const b of blocks) {
    if (!b.id) {throw fieldError("blocks", "block id is required");}
    if (seen.has(b.id)) {throw fieldError("blocks", "duplicate block id " + b.id);}
    seen.add(b.id);
    if (!extracted.has(b.id)) {throw fieldError("blocks", "block " + b.id + " has no matching content node");}
    if (extracted.get(b.id) !== b.text) {throw fieldError("blocks", "block " + b.id + " text does not match content node text");}
  }
  for (const bid of order) {if (!seen.has(bid)) {throw fieldError("content", "content node " + bid + " has no matching block");}}
};

/** `code_point_slice`: None (null) when the range is empty or out of bounds. */
export const codePointSlice = (s: string, start: number, end: number): string | null => {
  const points = Array.from(s);
  if (start < 0 || end < 0 || start >= end) {return null;}
  if (end > points.length || start >= points.length) {return null;}
  return points.slice(start, end).join("");
};

export const computeQuality = (blocks: Array<Block>): Quality => {
  const issues: Array<QualityIssue> = [];
  let unsupported = 0;
  for (const b of blocks) {
    if (b.claimStatus === "UNSUPPORTED") {
      unsupported += 1;
      issues.push({ code: "UNSUPPORTED_CLAIM", severity: "ERROR", blockId: b.id, message: "block has no evidence references" });
    } else if (b.claimStatus === "NEEDS_REVIEW") {
      issues.push({ code: "NEEDS_REVIEW", severity: "WARN", blockId: b.id, message: "evidence span does not literally appear in block text" });
    }
  }
  const fidelity = blocks.length ? Math.floor(((blocks.length - unsupported) * 100) / blocks.length) : null;
  return { jobFit: null, evidenceFidelity: fidelity, readability: null, ats: null, method: "RULE_BASED", issues };
};

/** `hunk_edits`: diff hunks to (old, new) text replacements. */
export const hunkEdits = (hunks: Array<unknown>): Array<[string, string]> => {
  const edits: Array<[string, string]> = [];
  let anchor: string | null = null;
  let removed: Array<string> = [];
  let added: Array<string> = [];
  const flush = (): void => {
    if (removed.length) {edits.push([removed.join("\n"), added.join("\n")]);}
    else if (added.length) {
      if (anchor === null) {throw fieldError("hunks", "an added line needs a context line before it");}
      edits.push([anchor, anchor + "\n" + added.join("\n")]);
    }
    removed = [];
    added = [];
  };
  for (const raw of hunks) {
    const hunk = isObject(raw) ? raw : {};
    const sign = hunk.sign ? String(hunk.sign) : "";
    const text = hunk.text ? String(hunk.text) : "";
    if (sign === "-") {
      if (added.length) {flush();}
      removed.push(text);
    } else if (sign === "+") {
      added.push(text);
    } else {
      flush();
      anchor = text;
    }
  }
  flush();
  return edits;
};

const replaceInNode = (n: Node, old: string, next: string, state: { applied: boolean }): void => {
  if (state.applied) {return;}
  if (n.type === "text" && String(n.text ?? "").includes(old)) {
    n.text = String(n.text).replace(old, () => next);
    state.applied = true;
    return;
  }
  for (const c of children(n)) {replaceInNode(c, old, next, state);}
};

/** `_replaced`: apply edits to a copy of the content and blocks. */
interface Replaced { content: Node; blocks: Array<Block>; applied: boolean }

export const replaced = (content: unknown, blocks: Array<Block>, edits: Array<[string, string]>): Replaced => {
  const cloned: unknown = structuredClone(content);
  const copy: Node = isObject(cloned) ? cloned : {};
  const copied = structuredClone(blocks);
  for (const [old, next] of edits) {
    const state = { applied: false };
    replaceInNode(copy, old, next, state);
    if (!state.applied) {return { content: copy, blocks: copied, applied: false };}
    for (const b of copied) {if (b.text.includes(old)) {b.text = b.text.replace(old, () => next);}}
  }
  return { content: copy, blocks: copied, applied: edits.length > 0 };
};

/** Blocks as Python's `Block` model reads them back from jsonb. */
export const blocksOf = (value: unknown): Array<Block> => (Array.isArray(value) ? value : []).map((raw) => {
  const b = isObject(raw) ? raw : {};
  const rawRefs: unknown = b.evidenceRefs ?? b.evidence_refs;
  const refs = (Array.isArray(rawRefs) ? rawRefs : []).map((r: unknown) => {
    const ref = isObject(r) ? r : {};
    return { evidenceId: String(ref.evidenceId ?? ref.evidence_id), start: Number(ref.start), end: Number(ref.end) };
  });
  return { id: String(b.id ?? ""), text: String(b.text ?? ""), evidenceRefs: refs, claimStatus: String(b.claimStatus ?? b.claim_status ?? "") };
});

const nullable = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/** `Quality` as Python's model reads it back from jsonb (issue `blockId` dropped when null). */
export const qualityOf = (value: unknown): Quality => {
  const q = isObject(value) ? value : {};
  const issues = (Array.isArray(q.issues) ? q.issues : []).map((raw) => {
    const i = isObject(raw) ? raw : {};
    const blockId = i.blockId ?? i.block_id;
    const base = { code: String(i.code), severity: String(i.severity) };
    if (blockId === null || blockId === undefined) {return { ...base, message: String(i.message) };}
    return { ...base, blockId: String(blockId), message: String(i.message) };
  });
  return {
    jobFit: nullable(q.jobFit ?? q.job_fit),
    evidenceFidelity: nullable(q.evidenceFidelity ?? q.evidence_fidelity),
    readability: nullable(q.readability),
    ats: nullable(q.ats),
    method: String(q.method ?? "RULE_BASED"),
    issues,
  };
};
