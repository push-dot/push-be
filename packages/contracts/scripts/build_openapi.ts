import { writeFileSync } from "node:fs";

import { routes, schemas } from "../spec/index.ts";
import type { Route, Schema } from "../spec/shared.ts";

const IDEMPOTENCY_KEY = { $ref: "#/components/parameters/IdempotencyKey" };

const sortKeys = (value: Schema): Schema =>
  Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortDeep(value[key])]));

const sortDeep = (value: Schema[string]): Schema[string] => {
  if (Array.isArray(value)) {return value.map(sortDeep);}
  if (value && typeof value === "object") {return sortKeys(value);}
  return value;
};

const operationIdOf = (method: string, path: string): string => {
  const scoped = path.startsWith("/api/v1/") ? path.slice("/api/v1".length) : `/root${path}`;
  const words = scoped.replaceAll(/\{(\w+)\}/g, "By-$1").split(/[/_-]/).filter(Boolean);
  return method + words.map((word) => word[0].toUpperCase() + word.slice(1)).join("");
};

const operationOf = ({ method, path, owner, spec }: Route): Schema => {
  const auth = spec.auth ?? "user";
  const needsKey = method === "post" && auth === "user" && !path.endsWith("/stream");
  const params = [...(spec.params ?? []), ...(needsKey ? [IDEMPOTENCY_KEY] : [])];
  const operation: Schema = {
    operationId: operationIdOf(method, path),
    tags: [spec.tag],
    summary: spec.summary,
    "x-owner": owner,
    responses: { ...spec.responses, default: { $ref: "#/components/responses/Error" } },
  };
  if (spec.description) {operation.description = spec.description;}
  if (spec.planned) {operation["x-planned"] = true;}
  if (auth === "public") {operation.security = [];}
  else if (auth === "optional") {operation.security = [{}, { bearer: [] }];}
  if (params.length) {operation.parameters = params;}
  if (spec.body) {operation.requestBody = spec.body;}
  return operation;
};

const danglingRefs = (spec: Schema): Array<string> => {
  const text = JSON.stringify(spec);
  const names = new Set(Object.keys(schemas));
  return [...text.matchAll(/"#\/components\/schemas\/([^"]+)"/g)].flatMap((m) => (names.has(m[1]) ? [] : [m[1]]));
};

export const buildSpec = (): Schema => {
  const paths: Record<string, Record<string, Schema>> = {};
  const operationIds = new Set<string>();
  for (const r of routes) {
    const item = (paths[r.path] ??= {});
    if (item[r.method]) {throw new Error(`duplicate route ${r.method.toUpperCase()} ${r.path}`);}
    item[r.method] = operationOf(r);
    const id = String(item[r.method].operationId);
    if (operationIds.has(id)) {throw new Error(`duplicate operationId ${id}`);}
    operationIds.add(id);
  }
  const spec = sortKeys({
    openapi: "3.1.0",
    info: {
      title: "Push API",
      version: "1.0.0",
      description: "Every route a client can call through the gateway. x-owner names the worker that answers it. Webhooks, /internal and AI worker act-as routes are not listed. Public core routes and GET /api/v1/healthz are 60 requests per minute per IP. Authenticated core routes and gateway user routes are 600 per minute per user. Those 429 RATE_LIMITED responses have no retryAfterSec.",
    },
    servers: [{ url: "/" }],
    security: [{ bearer: [] }],
    paths,
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      parameters: {
        IdempotencyKey: {
          name: "Idempotency-Key",
          in: "header",
          required: true,
          description: "UUID. Required on authenticated POST routes except those ending in /stream. The same key and body replays the first response. A different body, or a key still in flight, is 409 IDEMPOTENCY_CONFLICT. A missing or non-UUID key is 400 VALIDATION_ERROR.",
          schema: { type: "string", format: "uuid" },
        },
      },
      responses: {
        Error: {
          description: "Error",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
        },
      },
      schemas,
    },
  });
  const dangling = danglingRefs(spec);
  if (dangling.length) {throw new Error(`unknown schemas: ${[...new Set(dangling)].join(", ")}`);}
  return spec;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = new URL("../openapi.json", import.meta.url);
  writeFileSync(out, JSON.stringify(buildSpec(), null, 2) + "\n");
  console.log(`wrote ${out.pathname} (${routes.length} operations)`);
}
