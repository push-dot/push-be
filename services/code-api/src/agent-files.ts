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
