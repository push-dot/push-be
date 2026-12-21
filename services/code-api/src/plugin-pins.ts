// Reviewed hashes of the vendored bundles. scripts/bundle-plugins.mjs output must match; update a pin only in a reviewed change together with the new bundle.

import type { PluginBundle } from "./manifest.ts";

export const PLUGIN_PINS = {
  pstack: "7bcc24a81cdcdf6f31681c194ff2407c533ea4d4fcf74440f861fa7d4b871f0c",
  superpowers: "3c29b95b47fd0bf8137b22cc049f4763fe7676d7f0aa49eb7addc50554f06559",
} satisfies Readonly<Record<string, string>>;

export const bundleHash = async (bundle: PluginBundle): Promise<string> => {
  const bytes = new TextEncoder().encode(JSON.stringify(bundle.parts));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

const verified = new Map<string, Promise<boolean>>();

export const verifyBundle = (
  plugin: { id: string; bundle?: PluginBundle },
  pins: Readonly<Record<string, string>> = PLUGIN_PINS,
): Promise<boolean> => {
  if (!plugin.bundle) {return Promise.resolve(true);}
  const cached = verified.get(plugin.id);
  if (cached) {return cached;}
  const result = bundleHash(plugin.bundle).then((hash) => hash === pins[plugin.id]);
  verified.set(plugin.id, result);
  return result;
};