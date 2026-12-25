import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { once } from "node:events";

export type Fault = "hang" | "429" | "503" | "cut" | "cut-body";

/** A local server answering with `answer`, and a fetch that sends every call to it. */
export const local = async (answer: (request: IncomingMessage, response: ServerResponse) => void) => {
  const server = createServer(answer);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || address === null) {throw new Error("no port");}
  const origin = `http://127.0.0.1:${address.port}`;
  const toServer: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const to = origin + url.pathname + url.search;
    return input instanceof Request ? fetch(new Request(to, input), init) : fetch(to, init);
  };
  const close = () => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  return { fetch: toServer, close };
};

/** A local server that fails as `fault` says. */
export const faulty = async (fault: Fault) => {
  const calls: Array<string> = [];
  const server = await local((request, response) => {
    calls.push(`${request.method} ${request.url}`);
    if (fault === "cut") {request.socket.destroy(); return;}
    if (fault === "cut-body") {
      response.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      response.write("{", () => response.socket?.destroy());
      return;
    }
    if (fault === "hang") {return;}
    response.writeHead(Number(fault), { "content-type": "application/json" });
    response.end("{}");
  });
  return { ...server, calls };
};
