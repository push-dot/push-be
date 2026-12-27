import assert from "node:assert/strict";
import test from "node:test";

import { maskForLog as browserLine, maskLogs as browserLogs } from "../../browser-worker/src/error-log.ts";
import { maskForLog as codeLine, maskLogs as codeLogs } from "../../code-api/src/error-log.ts";
import { maskForLog as gatewayLine, maskLogs as gatewayLogs } from "../../gateway/src/error-log.ts";
import { sentryOptions as gatewaySentry } from "../../gateway/src/observability.ts";
import { maskForLog, maskLogs } from "../src/error-log.ts";
import { sentryOptions } from "../src/observability.ts";
import { scrubPii } from "../src/pii.ts";

// One of each of the seven kinds, as a line would carry it.
const LINE = "주민번호는 900101-1234567 / 카드 4111-1111-1111-1111 / 여권 M12345678 / 계좌 110-123-456789 / "
  + "면허 11-12-123456-78 / CVC 123 / 건강보험증 번호 1-1234567890";
const FULL = ["900101-1234567", "4111-1111-1111-1111", "M12345678", "110-123-456789", "11-12-123456-78", "CVC 123", "1-1234567890"];
const READABLE = JSON.stringify({
  request_id: "req_ec576925-8faa-4ab2-8051-04dcdc9b2dde", trace_id: "569496f63430517722180ad993987998",
  at: "2026-12-26T10:11:12.345Z", duration_ms: 12_345_678, count: 900_101, version: "1.19.6",
});

const none = (written: string, where: string): void => {
  for (const number of FULL) {assert.ok(!written.includes(number), `${where}: ${number}`);}
};

test("every service masks every kind in its log lines and leaves ids, times and counts", () => {
  const services = { core: [maskLogs, maskForLog], gateway: [gatewayLogs, gatewayLine], code: [codeLogs, codeLine], browser: [browserLogs, browserLine] } as const;
  for (const [name, [gate, line]] of Object.entries(services)) {
    const lines: Array<string> = [];
    const write = (...args: Array<unknown>): void => { lines.push(JSON.stringify(args)); };
    const target = { log: write, info: write, warn: write, error: write };
    gate(target);
    gate(target);
    for (const level of ["log", "info", "warn", "error"] as const) {target[level](LINE, { note: LINE }, new Error(LINE));}
    none(lines.join("\n"), name);
    assert.equal(line(READABLE), READABLE, name);
  }
});

test("the error reports of core and gateway carry no number in full", () => {
  const config = { service: "s", environment: "test", release: "", sentryDsn: "", ddApiKey: "", ddSite: "" };
  for (const options of [sentryOptions(config), gatewaySentry(config)]) {
    const sent = options.beforeSend({
      type: undefined, message: LINE, tags: { source: "app", note: LINE }, extra: { stack: LINE },
      breadcrumbs: [{ message: LINE, data: { arguments: [LINE] } }],
    });
    none(JSON.stringify(sent), "sentry");
  }
  none(scrubPii(LINE, { stack: true }), "scrubPii");
});
