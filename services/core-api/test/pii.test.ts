import assert from "node:assert/strict";
import { test } from "node:test";

import { scrubPii } from "../src/pii.ts";

test("emails, Korean and international phones, bearer and JWT tokens, and long secrets are scrubbed", () => {
  const scrubbed = scrubPii(
    "email a@b.com phone 010-1234-5678 intl +82 10 1234 5678 "
    + "Bearer abc.def.ghi jwt eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl token=supersecret",
  );
  for (const secret of [
    "a@b.com",
    "010-1234-5678",
    "+82 10 1234 5678",
    "abc.def.ghi",
    "eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl",
    "supersecret",
  ]) {
    assert.equal(scrubbed.includes(secret), false, secret);
  }
});

test("plain text without PII is unchanged", () => {
  assert.equal(scrubPii("TypeError at line 42"), "TypeError at line 42");
});
test("stack mode keeps long mangled symbols but still scrubs emails and tokens", () => {
  const symbol = "$s7PushBot12ContentViewV4bodyQrvgABCDEFGH";
  const scrubbed = scrubPii(`${symbol} user a@b.com Bearer xyz.abc.def`, { stack: true });
  assert.equal(scrubbed.includes(symbol), true);
  assert.equal(scrubbed.includes("a@b.com"), false);
  assert.equal(scrubbed.includes("xyz.abc.def"), false);
});
