import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const i = args.indexOf("--today");
const today = i !== -1 ? args[i + 1] : new Date().toISOString().slice(0, 10);

const pins = JSON.parse(readFileSync(".github/dependency-pins.json", "utf8"));
const dependabot = readFileSync(".github/dependabot.yml", "utf8");
const names = [...dependabot.matchAll(/dependency-name:\s*"([^"]+)"/g)].map((m) => m[1]);
const known = new Set(names);
const recorded = new Set(pins.map((p) => p.name));

const isValidDate = (s) => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return false;
  }
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

const problems = [];
for (const pin of pins) {
  if (!pin.reason) {
    problems.push(`missing reason: ${pin.name}`);
  }
  if (!isValidDate(pin.expires)) {
    problems.push(`invalid expires: ${pin.name} (${pin.expires})`);
  } else if (pin.expires < today) {
    problems.push(`expired ${pin.name} (${pin.expires}): ${pin.reason}`);
  }
  if (!known.has(pin.name)) {
    problems.push(`stale pin record: ${pin.name}`);
  }
}
for (const name of names) {
  if (!recorded.has(name)) {
    problems.push(`pin without a reason: ${name}`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) {
    process.stderr.write(`${problem}\n`);
  }
  process.exit(1);
}
process.stdout.write(`pins ok: ${pins.length}\n`);