import assert from "node:assert/strict";
import { test } from "node:test";

import { downloadHeaders } from "../src/http.ts";

test("downloadHeaders returns the unified download headers", () => {
  assert.deepEqual(downloadHeaders("report.pdf"), {
    "content-type": "application/octet-stream",
    "content-disposition": "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
  });
});

test("downloadHeaders strips CR/LF, controls, quotes, backslashes and path separators", () => {
  const headers = downloadHeaders("이력서 \"최종\"\r\n\\evil/name.pdf");
  const disposition = headers["content-disposition"];
  const hasControl = disposition.split("").some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
  assert.equal(hasControl, false);
  const match = /^attachment; filename="([ -~]*)"; filename\*=UTF-8''(.*)$/.exec(disposition);
  assert.ok(match);
  const fallback = match[1];
  const encoded = match[2];
  assert.equal(fallback.includes("\""), false);
  assert.equal(fallback.includes("\\"), false);
  assert.equal(fallback.includes("/"), false);
  assert.ok(fallback.includes("evil_name.pdf"));
  assert.equal(/['()*]/.test(encoded), false);
  assert.ok(encoded.includes(encodeURIComponent("이력서")));
  assert.ok(encoded.includes("evilname.pdf"));
});

test("downloadHeaders falls back to a safe name when nothing printable remains", () => {
  for (const name of ["", "\r\n\u0000"]) {
    const disposition = downloadHeaders(name)["content-disposition"];
    assert.equal(disposition, "attachment; filename=\"download\"; filename*=UTF-8''download");
  }
  const separators = downloadHeaders("///")["content-disposition"];
  assert.equal(separators, "attachment; filename=\"___\"; filename*=UTF-8''download");
});