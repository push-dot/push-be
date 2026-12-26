import assert from "node:assert/strict";
import { test } from "node:test";

import { CloudflareBrowserDriver } from "../src/driver.ts";
import { MASK_SELECTORS } from "../src/policy.ts";
import type { BrowserBinding } from "../src/types.ts";

const frameOf = (name: string, marking: () => Promise<void> = async () => {}) => {
  const frame = {
    gone: false,
    isDetached: () => frame.gone,
    evaluate: marking,
    locator: (selector: string) => `${name} ${selector}`,
  };
  return frame;
};
type FakeFrame = ReturnType<typeof frameOf>;

const usual = (name: string): Array<string> => [...MASK_SELECTORS, '[data-push-mask="1"]'].map((selector) => `${name} ${selector}`);
const cover = "html, input, textarea, select, [contenteditable]";
const fails = async (): Promise<void> => { throw new Error("no"); };

/** A picture fails, as in Playwright, when its mask holds a locator of a detached frame. */
const takePicture = async (frames: Array<FakeFrame>, during: () => void = () => {}) => {
  const masks: Array<Array<string>> = [];
  const page = {
    frames: () => frames,
    screenshot: async ({ mask }: { mask: Array<string> }) => {
      masks.push(mask);
      if (masks.length === 1) {during();}
      if (frames.some((frame) => frame.gone && mask.some((locator) => locator.startsWith(frame.locator(""))))) {throw new Error("Frame was detached");}
      return new Uint8Array([1]);
    },
  };
  const binding: BrowserBinding = { fetch };
  const driver = new CloudflareBrowserDriver(binding);
  Object.assign(driver, { page });
  return { picture: await driver.screenshotMasked(), masks };
};

test("all frames marked: the mask holds the fields and no whole frame", async () => {
  const { masks } = await takePicture([frameOf("main"), frameOf("child")]);
  assert.deepEqual(masks, [[...usual("main"), ...usual("child")]]);
});

test("a living frame whose fields cannot be marked is covered as a whole", async (context) => {
  context.mock.method(console, "warn", () => {});
  const { masks } = await takePicture([frameOf("main"), frameOf("child", fails)]);
  assert.ok(masks[0]?.includes(`child ${cover}`));
  assert.equal(masks[0]?.includes(`main ${cover}`), false);
});

test("a frame detached before the picture is not in the mask", async (context) => {
  context.mock.method(console, "warn", () => {});
  const child = frameOf("child", fails);
  child.gone = true;
  const { picture, masks } = await takePicture([frameOf("main"), child]);
  assert.equal(picture.length, 1);
  assert.deepEqual(masks, [usual("main")]);
});

test("a frame detached during the picture: taken again, with the cover of the frames still there", async (context) => {
  context.mock.method(console, "warn", () => {});
  const child = frameOf("child");
  const { picture, masks } = await takePicture([frameOf("main", fails), child], () => { child.gone = true; });
  assert.equal(picture.length, 1);
  assert.deepEqual(masks[1], [...MASK_SELECTORS.map((selector) => `main ${selector}`), `main ${cover}`]);
});

test("a picture that fails with every frame still there is not taken again", async () => {
  await assert.rejects(takePicture([frameOf("main")], () => { throw new Error("browser gone"); }), /browser gone/);
});
