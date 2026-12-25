import assert from "node:assert/strict";
import { test } from "node:test";

import { LIMIT_MS } from "../src/outside.ts";
import { notionRead } from "../src/routes/notion-client.ts";
import { ctxWith } from "../test-support/ctx.ts";
import { faulty } from "../test-support/faulty.ts";
import type { Fault } from "../test-support/faulty.ts";

LIMIT_MS.notion = 200;

const PAGE = "/pages/00000000-0000-0000-0000-000000000000";

for (const fault of ["hang", "429", "503", "cut", "cut-body"] satisfies Array<Fault>) {
  test(`a Notion read ends when Notion does this: ${fault}`, { timeout: 5000 }, async (t) => {
    const server = await faulty(fault);
    t.after(server.close);
    const read = () => notionRead(ctxWith({}, { fetch: server.fetch }), "token", PAGE);
    if (fault === "429" || fault === "503") {
      assert.equal((await read()).status, Number(fault));
    } else {
      await assert.rejects(read, { status: 502, code: "PROVIDER_ERROR" });
    }
  });
}
