import assert from "node:assert/strict";
import { test } from "node:test";

import { CloudflareBrowserDriver } from "../src/driver.ts";
import type { BrowserBinding } from "../src/types.ts";

test("a browser session that cannot be ended is logged, and close still answers", async (context) => {
  const lines: Array<string> = [];
  context.mock.method(console, "warn", (...args: Array<unknown>) => { lines.push(args.join(" ")); });
  const binding: BrowserBinding = { fetch, closeSession: async () => { throw new Error("no"); } };
  const driver = new CloudflareBrowserDriver(binding);
  Object.assign(driver, { browser: { sessionId: () => "s", close: async () => {} } });

  assert.equal(await driver.close(), undefined);
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /^browser session not ended Error/);
});
