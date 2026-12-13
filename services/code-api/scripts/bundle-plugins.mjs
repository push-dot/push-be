/**
 * Copies a pinned plugin snapshot into vendor/ and writes the Worker bundle.
 * The Worker imports the generated module. It does not fetch the upstream
 * repo when a session starts.
 *
 * Pins:
 *   superpowers  obra/superpowers v6.1.1 @ d884ae04edebef577e82ff7c4e143debd0bbec99  MIT
 *   pstack       cursor/plugins pstack/ 0.15.51 @ aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb  MIT
 *
 * Refresh: clone those commits, point SUPERPOWERS_SRC and PSTACK_SRC at them, rerun.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const root = join(import.meta.dirname, "..");
const superSrc = process.env.SUPERPOWERS_SRC ?? "/tmp/plugin-pins/superpowers";
const pstackSrc = process.env.PSTACK_SRC ?? "/tmp/plugin-pins/plugins/pstack";

const PINS = {
  superpowers: {
    exportName: "SUPERPOWERS",
    repository: "https://github.com/obra/superpowers",
    commit: "d884ae04edebef577e82ff7c4e143debd0bbec99",
    version: "6.1.1",
    license: "MIT",
    copyright: "Copyright (c) 2025 Jesse Vincent",
    src: superSrc,
    include: ["skills", "hooks", "LICENSE"],
  },
  pstack: {
    exportName: "PSTACK",
    repository: "https://github.com/cursor/plugins",
    commit: "aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb",
    version: "0.15.51",
    license: "MIT",
    copyright: "Copyright (c) 2026 Lauren Tan",
    src: pstackSrc,
    include: ["skills", "agents", "LICENSE", "plugin.json"],
  },
};

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      if (name === "node_modules" || name === ".git") {continue;}
      walk(path, out);
    } else {
      out.push(path);
    }
  }
  return out;
}

function textFile(path) {
  const bytes = readFileSync(path);
  if (bytes.includes(0)) {return null;}
  return bytes.toString("utf8");
}

function frontmatter(body) {
  if (!body.startsWith("---\n")) {return {};}
  const end = body.indexOf("\n---", 3);
  if (end < 0) {return {};}
  const fields = {};
  for (const line of body.slice(4, end).split("\n")) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) {continue;}
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    fields[match[1]] = value;
  }
  return fields;
}

function excluded(rel) {
  const parts = rel.replaceAll("\\", "/").split("/");
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i] === "scripts" && parts[i + 1] === "test") {return true;}
  }
  return parts.at(-1) === "report.md";
}

function kindFor(id, rel) {
  const path = rel.replaceAll("\\", "/");
  if (excluded(path)) {return null;}
  if (path.startsWith("hooks/")) {return "hook";}
  if (path.startsWith("agents/")) {return "agent";}
  const skill = path.match(/^skills\/([^/]+)\//);
  if (skill && skill[1].startsWith("principle-")) {return "rule";}
  if (id === "pstack" && path.startsWith("skills/")) {return "command";}
  if (path.startsWith("skills/")) {return "skill";}
  return null;
}

function partName(rel, meta) {
  if (typeof meta.name === "string" && meta.name.length > 0 && rel.endsWith("/SKILL.md")) {return meta.name;}
  return rel.replace(/\.md$/, "").replace(/\/SKILL$/, "");
}

function bundleOf(id, pin) {
  const parts = [];
  for (const path of walk(pin.src)) {
    const rel = relative(pin.src, path).replaceAll("\\", "/");
    const kind = kindFor(id, rel);
    if (!kind) {continue;}
    if (!rel.endsWith(".md") && !rel.startsWith("hooks/")) {continue;}
    const body = textFile(path);
    if (body === null) {continue;}
    const meta = frontmatter(body);
    const description = typeof meta.description === "string" ? meta.description : "";
    parts.push({ kind, name: partName(rel, meta), description, path: rel, body });
  }
  parts.sort((a, b) => a.path.localeCompare(b.path));
  return {
    repository: pin.repository,
    commit: pin.commit,
    version: pin.version,
    license: pin.license,
    parts,
  };
}

function copyTree(pin, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const include of pin.include) {
    const from = join(pin.src, include);
    const target = join(dest, include);
    mkdirSync(dirname(target), { recursive: true });
    const stat = statSync(from);
    if (stat.isDirectory()) {
      for (const file of walk(from)) {
        const rel = relative(from, file);
        if (rel.split("/").includes("node_modules")) {continue;}
        const body = textFile(file);
        if (body === null) {continue;}
        const out = join(target, rel);
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, body);
      }
    } else {
      const body = textFile(from);
      if (body !== null) {writeFileSync(target, body);}
    }
  }
  writeFileSync(join(dest, "PROVENANCE.md"), [
    `# ${pin.exportName.toLowerCase()}`,
    "",
    `Vendored from ${pin.repository} @ \`${pin.commit}\` (${pin.version}).`,
    `License: ${pin.license}. ${pin.copyright}.`,
    "The LICENSE file in this directory is the upstream notice and must stay with these files.",
    "Regenerate with `node scripts/bundle-plugins.mjs` from a checkout of that commit.",
    "",
  ].join("\n"));
}

function emit(file, exportName, bundle) {
  const source = [
    "// Generated by scripts/bundle-plugins.mjs. Do not edit.",
    "import type { PluginBundle } from \"../manifest.ts\";",
    "",
    `const bundle = ${JSON.stringify(bundle)} satisfies PluginBundle;`,
    `export const ${exportName}: PluginBundle = bundle;`,
    "",
  ].join("\n");
  writeFileSync(file, source);
}

mkdirSync(join(root, "src", "bundles"), { recursive: true });
const fromVendor = process.env.BUNDLE_FROM_VENDOR === "1";
for (const [id, pin] of Object.entries(PINS)) {
  const dest = join(root, "vendor", id);
  if (!fromVendor) {copyTree(pin, dest);}
  const bundle = bundleOf(id, fromVendor ? { ...pin, src: dest } : pin);
  emit(join(root, "src", "bundles", `${id}.ts`), pin.exportName, bundle);
}
