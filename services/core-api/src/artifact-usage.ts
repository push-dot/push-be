import { outside } from "./outside.ts";
import { asJsonObject, isJsonObject } from "./json.ts";
import type { JsonObject } from "./json.ts";
import type { RunTokens } from "./run-settle.ts";
import type { Ctx } from "./types.ts";

const bufferOf = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
};

const u16 = (b: Uint8Array, o: number): number => b[o] | (b[o + 1] << 8);
const u32 = (b: Uint8Array, o: number): number => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** Extracts one entry from a ZIP (GitHub artifacts are ZIPs). Only stored and deflate entries are handled. */
export const unzipEntry = async (bytes: Uint8Array, name: string): Promise<Uint8Array | null> => {
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (u32(bytes, i) === 0x06_05_4b_50) {eocd = i; break;}
  }
  if (eocd < 0) {return null;}
  const count = u16(bytes, eocd + 10);
  let offset = u32(bytes, eocd + 16);
  const decoder = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (u32(bytes, offset) !== 0x02_01_4b_50) {return null;}
    const method = u16(bytes, offset + 10);
    const compressedSize = u32(bytes, offset + 20);
    const nameLength = u16(bytes, offset + 28);
    const extraLength = u16(bytes, offset + 30);
    const commentLength = u16(bytes, offset + 32);
    const localOffset = u32(bytes, offset + 42);
    const entryName = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (entryName === name || entryName.endsWith("/" + name)) {
      if (u32(bytes, localOffset) !== 0x04_03_4b_50) {return null;}
      const localName = u16(bytes, localOffset + 26);
      const localExtra = u16(bytes, localOffset + 28);
      const start = localOffset + 30 + localName + localExtra;
      const data = bytes.subarray(start, start + compressedSize);
      if (method === 0) {return data.slice();}
      if (method !== 8) {return null;}
      const stream = new Blob([bufferOf(data)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
};

const count = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

/** Reads `<name>` from an artifact and maps its `usage` block; missing fields count as 0. */
export const usageFromArtifact = async (
  ctx: Ctx, token: string, repo: string, artifactId: number, name = "push-evidence.json",
): Promise<RunTokens | null> => {
  const res = await outside(ctx.deps.fetch ?? fetch, "download", "GITHUB_API_ERROR")(`https://api.github.com/repos/${repo}/actions/artifacts/${artifactId}/zip`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "push-core",
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!res.ok) {return null;}
  const entry = await unzipEntry(new Uint8Array(await res.arrayBuffer()), name);
  if (!entry) {return null;}
  let body: JsonObject;
  try {
    body = asJsonObject(JSON.parse(new TextDecoder().decode(entry)));
  } catch {
    return null;
  }
  const usage = isJsonObject(body.usage) ? body.usage : body;
  return {
    input: count(usage.inputTokens ?? usage.input_tokens),
    output: count(usage.outputTokens ?? usage.output_tokens),
    cacheRead: count(usage.cacheReadTokens ?? usage.cache_read_tokens),
    cacheWrite: count(usage.cacheWriteTokens ?? usage.cache_write_tokens),
  };
};
