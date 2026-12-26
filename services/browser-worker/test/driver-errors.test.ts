import assert from "node:assert/strict";
import { test } from "node:test";

import { CloudflareBrowserDriver } from "../src/driver.ts";

const fail = async (): Promise<never> => { throw new TypeError("text of the person"); };

test("a click and a fill the page refuses are logged without the text of the error", async (context) => {
  const lines: Array<string> = [];
  context.mock.method(console, "warn", (...args: Array<unknown>) => { lines.push(args.map(String).join(" ")); });
  const locator = { count: async () => 1, evaluate: async () => ({ tag: "input", type: "text" }), fill: fail, click: fail };
  const driver = new CloudflareBrowserDriver({ fetch });
  Object.assign(driver, { page: { locator: () => locator }, elements: [{ i: 0, role: "input", label: "name" }] });

  await assert.rejects(driver.fillFields([{ label: "name", value: "Hong" }]), /FILL_FAILED/);
  Object.assign(locator, { evaluate: async () => ({ tag: "button", type: "submit" }) });
  await assert.rejects(driver.clickSubmit("name"), /CLICK_FAILED/);
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? "", /^browser field not filled /);
  assert.match(lines[1] ?? "", /^browser button not clicked /);
  assert.doesNotMatch(lines.join(" "), /text of the person|Hong/);
});
