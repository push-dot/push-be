import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { isJsonObject } from "../src/http.ts";
import type { JsonObject } from "../src/http.ts";

/** Made-up. The file on disk holds REAL; the model only ever sees HIDDEN. */
export const REAL = "900101-1234567";
export const HIDDEN = "900101-1******";

export const REFUSAL = "this command holds a hidden number; change the file with the edit tool, which keeps the real one";

interface ToolCall { name: string; arguments: string }
interface Title { content: string }
type Reply = ToolCall | Title;

const isTitle = (reply: Reply): reply is Title => "content" in reply;

/** Fixed calls: bash sed, a bash here document, then edit. A request with no tools is a title. */
export function nextCall(messages: ReadonlyArray<{ role?: string }>, tools: unknown): Reply {
  const listed = Array.isArray(tools) ? tools.length : 0;
  if (listed === 0) {return { content: "note" };}
  const seen = messages.filter((message) => message.role === "tool").length;
  const calls: Array<ToolCall> = [
    { name: "bash", arguments: JSON.stringify({ command: `sed -i 's/old/${HIDDEN}/' note.txt` }) },
    { name: "bash", arguments: JSON.stringify({ command: `cat > note.txt <<'END'\n${HIDDEN}\nEND` }) },
    { name: "edit", arguments: JSON.stringify({ filePath: "note.txt", oldString: HIDDEN, newString: `${HIDDEN}\nmemo` }) },
  ];
  return calls[seen] ?? { content: "done" };
}

const completion = (reply: Reply, id: string) => {
  if (isTitle(reply)) {
    return { choices: [{ index: 0, message: { role: "assistant", content: reply.content }, finish_reason: "stop" }] };
  }
  return {
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id, type: "function", function: { name: reply.name, arguments: reply.arguments } }],
      },
      finish_reason: "tool_calls",
    }],
  };
};

/** One chunk for the delta, then one chunk whose finish_reason closes the turn. Tool calls carry index 0. */
const streamBody = (payload: ReturnType<typeof completion>): string => {
  const choice = payload.choices[0];
  const message = choice?.message;
  const calls = message && "tool_calls" in message ? message.tool_calls : undefined;
  const delta = calls
    ? { role: message.role, content: message.content, tool_calls: calls.map((call, index) => ({ index, ...call })) }
    : { role: message?.role, content: message && "content" in message ? message.content : "" };
  const finish = choice?.finish_reason ?? "stop";
  const first = { choices: [{ index: 0, delta }] };
  const last = { choices: [{ index: 0, delta: {}, finish_reason: finish }] };
  return `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`;
};

const readBody = (req: IncomingMessage): Promise<string> => new Promise((resolve) => {
  const chunks: Array<Buffer> = [];
  req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
  req.on("end", () => { resolve(Buffer.concat(chunks).toString("utf8")); });
});

const rolesOf = (value: unknown): Array<{ role?: string }> => {
  if (!Array.isArray(value)) {return [];}
  const roles: Array<{ role?: string }> = [];
  for (const item of value) {
    if (!isJsonObject(item)) {roles.push({}); continue;}
    const role = item.role;
    roles.push({ role: typeof role === "string" ? role : undefined });
  }
  return roles;
};

const answer = (res: ServerResponse, body: string): void => {
  let parsed: JsonObject = {};
  try {
    const value: unknown = JSON.parse(body);
    if (isJsonObject(value)) {parsed = value;}
  } catch {
    parsed = {};
  }
  const messages = rolesOf(parsed.messages);
  const seen = messages.filter((message) => message.role === "tool").length;
  const payload = completion(nextCall(messages, parsed.tools), `call_${seen + 1}`);
  if (parsed.stream === true) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(streamBody(payload));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
};

/** A chat-completions stub on 127.0.0.1. `url` ends at `/v1`, which is what the OpenCode provider appends to. */
export function startStub(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void readBody(req).then((body) => { answer(res, body); });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((done, fail) => { server.close((error) => { if (error) {fail(error);} else {done();} }); }),
      });
    });
  });
}
