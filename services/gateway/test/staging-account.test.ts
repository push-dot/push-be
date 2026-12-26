import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { createAccount, deleteAccount } from "../scripts/staging-account.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

test("the database gets the hashes of the tokens, and a failed delete is told without its text", async () => {
  const sent: Array<unknown> = [];
  const { token, refreshToken } = await createAccount(async (_, params) => { sent.push(...params); return []; },
    { subject: "x-1", name: "x", plan: "FREE" });
  assert.ok(sent.includes(hash(token)) && sent.includes(hash(refreshToken)));
  assert.ok(!sent.includes(token) && !sent.includes(refreshToken));
  const lines: Array<string> = [];
  const gone = await deleteAccount(async () => { throw new Error("host"); }, "x-", "x-1", (line) => lines.push(line));
  assert.deepEqual([gone, lines], [false, ["MISS clean-up failed"]]);
});
