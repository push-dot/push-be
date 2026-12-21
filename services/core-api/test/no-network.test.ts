import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";

test("fetch to a remote host is blocked", async () => {
  await assert.rejects(fetch("https://example.com"), /fake it instead/);
});

test("net.connect to a remote host is blocked", () => {
  assert.throws(() => net.connect({ host: "93.184.215.14", port: 443 }), /fake it instead/);
});

test("a loopback server accepts a local client", async () => {
  const server = net.createServer();
  const listening = new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  await new Promise<void>((resolve, reject) => {
    const client = net.connect({ host: "127.0.0.1", port: address.port }, () => {
      client.end();
      resolve();
    });
    client.once("error", reject);
  });
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});