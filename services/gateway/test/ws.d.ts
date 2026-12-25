// The live-Postgres helper in core-api imports ws. This package does not depend on @types/ws.
declare module "ws" {
  import type { Server } from "node:http";
  export class WebSocket {
    static readonly OPEN: number;
    readonly readyState: number;
    send(data: Uint8Array): void;
    close(): void;
    terminate(): void;
    on(event: "message", listener: (data: Uint8Array) => void): this;
    on(event: "close", listener: () => void): this;
  }
  export class WebSocketServer {
    constructor(options: { server: Server });
    readonly clients: Set<WebSocket>;
    on(event: "connection", listener: (socket: WebSocket) => void): this;
    close(): void;
  }
}
