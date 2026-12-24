import { Socket } from "node:net";

const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const blocked = (host: string): Error => new Error(`test tried to reach ${host}; fake it instead`);

const realFetch = globalThis.fetch;
globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!LOCAL.has(url.hostname)) {return Promise.reject(blocked(url.hostname));}
  return realFetch(input, init);
};

type Connect = (this: Socket, ...args: Array<unknown>) => Socket;

function isConnect(value: unknown): value is Connect {
  return typeof value === "function";
}

function isArgList(value: unknown): value is Array<unknown> {
  return Array.isArray(value);
}

const realConnect: unknown = Object.getOwnPropertyDescriptor(Socket.prototype, "connect")?.value;
if (!isConnect(realConnect)) {throw new Error("Socket.prototype.connect is not a function");}

Socket.prototype.connect = function connect(this: Socket, ...args: Array<unknown>): Socket {
  // net.connect() calls socket.connect([options, callback]) with the normalized args.
  const [first, second] = isArgList(args[0]) ? args[0] : args;
  const host = typeof first === "object" && first !== null
    ? ("path" in first ? "localhost" : String((first as { host?: string }).host ?? "localhost"))
    : typeof second === "string" ? second : "localhost";
  if (!LOCAL.has(host)) {throw blocked(host);}
  return realConnect.apply(this, args);
};