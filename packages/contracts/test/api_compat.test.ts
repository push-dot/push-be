import assert from "node:assert/strict";
import { test } from "node:test";

import { breaks } from "../scripts/api_compat.ts";
import type { Spec } from "../scripts/api_compat.ts";

const isObj = (value: unknown): value is Spec =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const asObj = (value: unknown): Spec => (isObj(value) ? value : {});

const before: Spec = {
  paths: {
    "/x": {
      get: {
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { data: { $ref: "#/components/schemas/Item" } },
                  required: ["data"],
                },
              },
            },
          },
        },
      },
    },
    "/y": {
      post: {
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { a: { type: "string" }, b: { type: "string" } },
                required: ["a"],
              },
            },
          },
        },
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: { type: "object", properties: { ok: { type: "boolean" } } },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Item: {
        type: "object",
        properties: { id: { type: "string" }, name: { type: "string" } },
        required: ["id", "name"],
      },
    },
  },
};

const clone = (): Spec => structuredClone(before);

test("the same spec has no breaks", () => {
  assert.deepEqual(breaks(before, clone()), []);
});

test("a response property removed from a referenced schema is a break", () => {
  const after = clone();
  const item = asObj(asObj(asObj(after.components).schemas).Item);
  delete asObj(item.properties).name;
  assert.ok(breaks(before, after).includes("GET /x response /data/name removed"));
});

test("a removed path is a break", () => {
  const after = clone();
  delete asObj(after.paths)["/y"];
  assert.ok(breaks(before, after).includes("POST /y removed"));
});

test("a request property that becomes required is a break", () => {
  const after = clone();
  const post = asObj(asObj(asObj(after.paths)["/y"]).post);
  const content = asObj(asObj(post.requestBody).content);
  const schema = asObj(asObj(content["application/json"]).schema);
  schema.required = ["a", "b"];
  assert.ok(breaks(before, after).includes("POST /y request /b now required"));
});

const withConsent = (required: Array<string>): Array<string> => {
  const after = clone();
  const post = asObj(asObj(asObj(after.paths)["/y"]).post);
  const schema = asObj(asObj(asObj(asObj(post.requestBody).content)["application/json"]).schema);
  asObj(schema.properties).consent = { type: "object", properties: { agreed: { type: "boolean" } }, required: ["agreed"] };
  schema.required = required;
  return breaks(before, after);
};

test("a new optional object may require its own fields, a new required one may not", () => {
  assert.deepEqual(withConsent(["a"]), []);
  assert.ok(withConsent(["a", "consent"]).includes("POST /y request /consent now required"));
});
