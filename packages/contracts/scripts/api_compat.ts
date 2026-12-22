import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/* oxlint-disable quality/no-unsafe-dictionary-type -- openapi.json is parsed JSON; Spec stays loose and every field is narrowed by a helper. */
export type Spec = Record<string, unknown>;
type Resolved = { node: Spec; seen: Set<string> };
type Entry = { change?: unknown; reason?: unknown };

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const STATUSES = ["200", "201"];
const REF = "#/components/schemas/";

const isObj = (value: unknown): value is Spec =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const obj = (value: unknown): Spec => (isObj(value) ? value : {});
const list = (value: unknown): Array<unknown> => (Array.isArray(value) ? value : []);
const pointer = (base: string, key: string): string =>
  `${base}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;

// Resolve local schema $refs. seen holds the names on the current chain so a cycle stops.
const deref = (spec: Spec, value: unknown, seen: Set<string>): Resolved => {
  const node = obj(value);
  const ref = typeof node.$ref === "string" ? node.$ref : "";
  if (!ref.startsWith(REF)) {return { node, seen };}
  const name = ref.slice(REF.length);
  if (seen.has(name)) {return { node: {}, seen };}
  const siblings = { ...node };
  delete siblings.$ref;
  const target = obj(obj(obj(spec.components).schemas)[name]);
  return deref(spec, { ...target, ...siblings }, new Set(seen).add(name));
};

// Every property pointer under a schema, plus every required property pointer.
const collect = (
  spec: Spec,
  value: unknown,
  at: string,
  seen: Set<string>,
  properties: Set<string>,
  required: Set<string>,
): void => {
  const { node, seen: chain } = deref(spec, value, seen);
  for (const member of list(node.allOf)) {collect(spec, member, at, new Set(chain), properties, required);}
  const props = obj(node.properties);
  const req = new Set(list(node.required).filter((name): name is string => typeof name === "string"));
  for (const [name, child] of Object.entries(props)) {
    const childAt = pointer(at, name);
    properties.add(childAt);
    if (req.has(name)) {required.add(childAt);}
    collect(spec, child, childAt, new Set(chain), properties, required);
  }
  if (node.items !== undefined) {collect(spec, node.items, `${at}/0`, new Set(chain), properties, required);}
};

// Every property pointer above this one. An array step ("/0") is not a property.
const ancestors = (at: string): Array<string> => {
  const parts = at.split("/").slice(1, -1);
  return parts.flatMap((part, i) => (part === "0" ? [] : ["/" + parts.slice(0, i + 1).join("/")]));
};

const jsonSchema = (holder: Spec): Spec | undefined => {
  const schema = obj(obj(holder.content)["application/json"]).schema;
  return schema === undefined ? undefined : obj(schema);
};
const responseSchema = (op: Spec, status: string): Spec | undefined =>
  jsonSchema(obj(obj(op.responses)[status]));
const requestSchema = (op: Spec): Spec | undefined => jsonSchema(obj(op.requestBody));

export function breaks(before: Spec, after: Spec): Array<string> {
  const found: Array<string> = [];
  const beforePaths = obj(before.paths);
  const afterPaths = obj(after.paths);
  for (const [path, rawItem] of Object.entries(beforePaths)) {
    const beforeItem = obj(rawItem);
    const afterItem = obj(afterPaths[path]);
    for (const method of METHODS) {
      if (!Object.hasOwn(beforeItem, method)) {continue;}
      const label = `${method.toUpperCase()} ${path}`;
      if (!Object.hasOwn(afterItem, method)) {
        found.push(`${label} removed`);
        continue;
      }
      const beforeOp = obj(beforeItem[method]);
      const afterOp = obj(afterItem[method]);
      for (const status of STATUSES) {
        const beforeSchema = responseSchema(beforeOp, status);
        if (beforeSchema === undefined) {continue;}
        const beforeProps = new Set<string>();
        collect(before, beforeSchema, "", new Set(), beforeProps, new Set());
        const afterProps = new Set<string>();
        const afterSchema = responseSchema(afterOp, status);
        if (afterSchema !== undefined) {collect(after, afterSchema, "", new Set(), afterProps, new Set());}
        for (const at of beforeProps) {
          if (!afterProps.has(at)) {found.push(`${label} response ${at} removed`);}
        }
      }
      const beforeBody = requestSchema(beforeOp);
      const afterBody = requestSchema(afterOp);
      const beforeRequired = new Set<string>();
      const beforeFields = new Set<string>();
      const afterRequired = new Set<string>();
      if (beforeBody !== undefined) {collect(before, beforeBody, "", new Set(), beforeFields, beforeRequired);}
      if (afterBody !== undefined) {collect(after, afterBody, "", new Set(), new Set(), afterRequired);}
      for (const at of afterRequired) {
        // A field inside a new optional object is asked only of a client that sends that object.
        const newOptionalParent = ancestors(at).some((parent) => !beforeFields.has(parent) && !afterRequired.has(parent));
        if (!beforeRequired.has(at) && !newOptionalParent) {found.push(`${label} request ${at} now required`);}
      }
    }
  }
  return found;
}

const parseSpec = (text: string): Spec => {
  const parsed: unknown = JSON.parse(text);
  if (!isObj(parsed)) {throw new Error("openapi.json is not an object");}
  return parsed;
};

const parseEntries = (text: string): Array<Entry> => {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) {throw new Error("api-breaks.json is not an array");}
  return parsed.map((entry: unknown) => {
    const value = obj(entry);
    return { change: value.change, reason: value.reason };
  });
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const before = parseSpec(
    execFileSync("git", ["show", "origin/main:packages/contracts/openapi.json"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
  const after = parseSpec(readFileSync("packages/contracts/openapi.json", "utf8"));
  const entries = parseEntries(readFileSync("packages/contracts/api-breaks.json", "utf8"));
  const found = breaks(before, after);
  const allowed = new Set(entries.map((entry) => entry.change));
  const unrecorded = found.filter((change) => !allowed.has(change));
  const missingReason = entries.filter(
    (entry) => typeof entry.reason !== "string" || entry.reason.trim() === "",
  );
  for (const change of unrecorded) {console.error(change);}
  for (const entry of missingReason) {
    console.error(`api-breaks.json entry has no reason: ${String(entry.change)}`);
  }
  if (unrecorded.length > 0 || missingReason.length > 0) {process.exit(1);}
  console.log(`api compat ok: ${found.length} recorded breaks`);
}