import { workspaceName } from "./attachments.ts";
import { base64Of } from "./http.ts";
import type { Sandbox } from "./sandbox.ts";
import type { AttachmentFile } from "./types.ts";
import { RunError } from "./agent-error.ts";
import { PATH, lastLines } from "./agent-output.ts";

export const ATTACHMENT_DIR = ".push-attachments";

/**
 * Replaces <cwd>/.push-attachments with this message's files (JSON from stdin: name and base64 body)
 * and keeps the folder out of git through .git/info/exclude.
 */
export const PLACE_ATTACHMENTS = `const fs = require("fs"), path = require("path");
const root = path.join(process.cwd(), ${JSON.stringify(ATTACHMENT_DIR)});
let text = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => { text += chunk; }).on("end", () => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  for (const file of JSON.parse(text)) {
    const target = path.resolve(root, file.name);
    if (path.dirname(target) !== root) continue;
    fs.writeFileSync(target, Buffer.from(file.body, "base64"));
  }
  const exclude = path.join(process.cwd(), ".git", "info", "exclude");
  const line = "/" + ${JSON.stringify(ATTACHMENT_DIR)} + "/";
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  if (!current.split("\\n").includes(line)) fs.appendFileSync(exclude, (current && !current.endsWith("\\n") ? "\\n" : "") + line + "\\n");
});`;

/** The prompt the agent gets: the user's text, then where each attached file is. */
export function promptWithAttachments(prompt: string, files: Array<{ name: string; mediaType: string; kind: string; path: string }>): string {
  if (!files.length) {return prompt;}
  const lines = files.map((file) => {
    const how = file.kind === "text" ? "text file" : `${file.kind}; open it with the read tool to see it`;
    return `- ${file.path} (${file.name}, ${file.mediaType}, ${how})`;
  });
  return `${prompt}\n\nThe user attached these files. They are in the working directory, not tracked by git; do not commit them:\n${lines.join("\n")}`;
}

export async function placeAttachments(
  sandbox: Sandbox, files: Array<AttachmentFile>, cwd: string, signal: AbortSignal, scrub: (text: string) => string,
): Promise<Array<{ name: string; mediaType: string; kind: string; path: string }>> {
  const placed = files.map((file, index) => ({ file, name: workspaceName(file.name, index) }));
  const proc = await sandbox.exec(["node", "-e", PLACE_ATTACHMENTS], {
    cwd, env: { PATH }, signal,
    stdin: JSON.stringify(placed.map((item) => ({ name: item.name, body: base64Of(item.file.content) }))),
  });
  const lines: Array<string> = [];
  for await (const line of proc.lines) {lines.push(scrub(line));}
  if (await proc.exitCode !== 0) {throw new RunError("ATTACHMENTS_FAILED", lastLines(lines));}
  return placed.map((item) => ({
    name: item.file.name, mediaType: item.file.mediaType, kind: item.file.kind, path: `${ATTACHMENT_DIR}/${item.name}`,
  }));
}
