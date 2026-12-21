import assert from "node:assert/strict";
import { test } from "node:test";

import {
  allowedDomainsFor,
  detectBlocker,
  filterStorageState,
  forbiddenAction,
  forbiddenPath,
  formHash,
  isPrivateHost,
  normalizeDomain,
  sanitizeForm,
} from "../src/policy.ts";

test("only a normal https site domain is accepted", () => {
  assert.equal(normalizeDomain("Shop.Example.test."), "shop.example.test");
  assert.equal(normalizeDomain("https://shop.example.test/login"), "shop.example.test");
  for (const bad of [
    "google.com",
    "https://accounts.google.com/signin",
    "google.co.kr",
    "http://shop.example.test",
    "https://user:pw@shop.example.test",
    "not a host",
    "",
  ]) {
    assert.equal(normalizeDomain(bad), null, bad);
  }
});

test("cookies and origins stay on the bound site and never include Google", () => {
  const state = {
    cookies: [
      { name: "sid", value: "secret", domain: "shop.example.test" },
      { name: "sub", value: "x", domain: ".sub.shop.example.test" },
      { name: "foreign", value: "x", domain: "evil.example.test" },
      { name: "g", value: "x", domain: ".google.com" },
      { name: "g2", value: "x", domain: "accounts.google.com" },
    ],
    origins: [
      { origin: "https://shop.example.test" },
      { origin: "https://evil.example.test" },
      { origin: "http://shop.example.test" },
      { origin: "https://accounts.google.com" },
    ],
  };
  const filtered = filterStorageState(state, "shop.example.test");
  assert.deepEqual(filtered.cookies.map((c) => c.name), ["sid", "sub"]);
  assert.deepEqual(filtered.origins.map((o) => o.origin), ["https://shop.example.test"]);
});

test("guardrails name the apex and its subdomains only", () => {
  assert.deepEqual(allowedDomainsFor("shop.example.test"), [
    "shop.example.test",
    "*.shop.example.test",
  ]);
});

test("withdrawal and payment are refused even with approval", () => {
  for (const label of ["회원탈퇴", "결제하기", "주문하기", "Pay now", "Delete account"]) {
    assert.equal(forbiddenAction(label), true, label);
  }
  for (const path of ["/checkout", "/payment/card", "/account/withdraw"]) {
    assert.equal(forbiddenPath(path), true, path);
  }
  assert.equal(forbiddenAction("지원서 제출", "https://shop.example.test/apply"), false);
});

test("captcha and extra-auth steps stop the session", () => {
  assert.equal(detectBlocker("", ["https://www.google.com/recaptcha/api2/anchor"]), "captcha");
  assert.equal(detectBlocker("보안문자를 입력하세요", []), "captcha");
  assert.equal(detectBlocker("2단계 인증이 필요합니다", []), "extra_auth");
  assert.equal(detectBlocker("지원서를 작성해 주세요", []), null);
});

test("secret values are replaced by presence and length before they leave the page", () => {
  const form = sanitizeForm({
    url: "https://shop.example.test/apply",
    fields: [
      { label: "이름", kind: "text", value: "홍길동" },
      { label: "비밀번호", kind: "secret", value: "hunter2", present: true, length: 7 },
      { label: "주민등록번호", kind: "text", value: "900101-1234567" },
      { label: "카드번호", kind: "text", value: "4111111111111111" },
    ],
  });
  assert.deepEqual(form.fields, [
    { label: "이름", kind: "text", value: "홍길동" },
    { label: "비밀번호", kind: "secret", value: "••••", present: true, length: 7 },
    { label: "주민등록번호", kind: "secret", value: "••••", present: true, length: 14 },
    { label: "카드번호", kind: "secret", value: "••••", present: true, length: 16 },
  ]);
  assert.ok(!JSON.stringify(form).includes("hunter2"));
  assert.ok(!JSON.stringify(form).includes("900101"));
});

test("private, loopback, link-local and metadata hosts are blocked", () => {
  for (const host of [
    "169.254.169.254",
    "10.0.0.1",
    "127.0.0.1",
    "192.168.1.1",
    "172.20.0.1",
    "::1",
    "fd00::1",
    "fe80::1",
    "::ffff:10.0.0.1",
    "localhost",
    "a.internal",
  ]) {
    assert.equal(isPrivateHost(host), true, host);
  }
  for (const host of ["example.com", "8.8.8.8", "2606:4700::1111"]) {
    assert.equal(isPrivateHost(host), false, host);
  }
});

test("the same form keeps its hash and a changed value changes it", async () => {
  const base = sanitizeForm({
    url: "https://shop.example.test/apply",
    fields: [{ label: "이름", kind: "text", value: "홍길동" }],
  });
  const same = sanitizeForm({
    url: "https://shop.example.test/apply",
    fields: [{ label: "이름", kind: "text", value: "홍길동" }],
  });
  const changed = sanitizeForm({
    url: "https://shop.example.test/apply",
    fields: [{ label: "이름", kind: "text", value: "김철수" }],
  });
  assert.equal(await formHash(base), await formHash(same));
  assert.notEqual(await formHash(base), await formHash(changed));
});
