import assert from "node:assert/strict";
import { test } from "node:test";

import { asksForRefused, hasCardNumber, hasRrn, isRegistrable, normalizeDomain, payloadAsksForRefused, refusedValue, scrubChatText, urlMatchesDomain } from "../src/vault/guards.ts";

test("a 주민등록번호 is refused with and without the dash, and only with a real date and gender digit", () => {
  assert.equal(refusedValue("900101-1234567"), true);
  assert.equal(refusedValue("9001011234567"), true);
  assert.equal(refusedValue("９００１０１－１２３４５６７"), true, "full-width digits");
  assert.equal(refusedValue("내 번호는 010203-4123456 입니다"), true);
  assert.equal(refusedValue("850315-5123456"), true, "a foreigner number has the same shape");
  assert.equal(hasRrn("901301-1234567"), false, "month 13");
  assert.equal(hasRrn("900230-1234567"), false, "30 February");
  assert.equal(hasRrn("900101-9234567"), false, "gender digit 9");
  assert.equal(hasRrn("900101-12345678"), false, "one digit too many");
  assert.equal(refusedValue("123-45-6789"), true);
  assert.equal(asksForRefused("Social Security number"), true);
  assert.equal(refusedValue("hunter2-correct-horse"), false);
});

test("a card number is refused when it passes Luhn, with spaces or dashes", () => {
  assert.equal(hasCardNumber("4111111111111111"), true);
  assert.equal(hasCardNumber("4111 1111 1111 1111"), true);
  assert.equal(hasCardNumber("4111-1111-1111-1111"), true);
  assert.equal(hasCardNumber("378282246310005"), true, "15 digits");
  assert.equal(hasCardNumber("4111111111111112"), false, "fails Luhn");
  assert.equal(hasCardNumber("010-1234-5678"), false, "a phone number");
  assert.equal(hasCardNumber("411111111111"), false, "12 digits");
});

test("a label that asks for a 주민등록번호, a card number or an identity document is refused in Korean and English", () => {
  for (const label of [
    "주민등록번호", "주민번호 뒷자리", "주민 등록 번호", "카드 번호", "신용카드 번호를 입력", "체크카드",
    "Resident Registration Number", "SSN", "credit card number", "card no", "CVC",
    "여권 번호", "운전면허 번호", "운전 면허", "외국인등록번호", "외국인 등록 번호",
    "Passport number", "driver's license", "Alien Registration Number",
  ]) {
    assert.equal(asksForRefused(label), true, label);
  }
  for (const label of ["사람인 비밀번호", "인증 코드", "API key"]) {
    assert.equal(asksForRefused(label), false, label);
  }
  assert.equal(payloadAsksForRefused({ kind: "secret", site: { name: "x" }, label: "카드번호 앞 4자리" }), true);
  assert.equal(payloadAsksForRefused({ kind: "login", label: "사람인 로그인" }), false);
});

test("a password in a chat text is replaced with four bullets", () => {
  const cases: Array<[string, string]> = [
    ["비밀번호는 Hunter2!x", "비밀번호는 ••••"],
    ["비밀번호: abc12345 로 로그인해", "비밀번호: •••• 로 로그인해"],
    ["내 비번 qwer1234 야", "내 비번 •••• 야"],
    ["password: s3cret!", "password: ••••"],
    ["PW=abcd1234", "PW=••••"],
    ["pw is Zxcv9876", "pw is ••••"],
    ["900101-1234567 이게 내 번호", "900101-1****** 이게 내 번호"],
    ["카드 4111 1111 1111 1111 로 결제", "카드 **** **** **** 1111 로 결제"],
  ];
  for (const [input, want] of cases) {
    const got = scrubChatText(input);
    assert.deepEqual(got, { text: want, found: true }, input);
  }
});

test("a chat text without a secret is left alone", () => {
  for (const text of ["비밀번호 변경하는 법 알려줘", "비밀번호를 잊어버렸어요", "password reset flow를 설명해줘", "전화번호 010-1234-5678", "2026-12-16 마감"]) {
    assert.deepEqual(scrubChatText(text), { text, found: false }, text);
  }
  assert.equal(scrubChatText(scrubChatText("비밀번호는 abc123").text).found, false, "the mask is not a secret");
});

test("a login binds to a normalised domain", () => {
  assert.equal(normalizeDomain("https://WWW.Saramin.co.kr/zf_user/auth"), "saramin.co.kr");
  assert.equal(normalizeDomain("saramin.co.kr"), "saramin.co.kr");
  assert.equal(normalizeDomain("사람인.kr"), "xn--4i2b16ogtf.kr");
  assert.equal(normalizeDomain("co.kr"), null, "a public suffix");
  assert.equal(normalizeDomain("localhost"), null);
  assert.equal(normalizeDomain("https://[bad"), null, "not a URL");
  assert.equal(normalizeDomain("sara min.co.kr"), null, "a space");
  assert.equal(normalizeDomain("10.0.0.1"), null);
  assert.equal(normalizeDomain("https://user:pw@saramin.co.kr"), null, "userinfo");
  assert.equal(isRegistrable("saramin.co.kr"), true);
  assert.equal(isRegistrable("login.saramin.co.kr"), false);
  assert.equal(isRegistrable("foo.github.io"), false);
});

const ok = (url: string, domain: string) => urlMatchesDomain(url, domain);

test("a page URL gets the secret only for its bound host", () => {
  assert.equal(ok("https://saramin.co.kr/login", "saramin.co.kr"), true);
  assert.equal(ok("https://www.saramin.co.kr/login", "saramin.co.kr"), true);
  assert.equal(ok("https://SARAMIN.co.kr./login", "saramin.co.kr"), true, "case and a trailing dot");
  assert.equal(ok("https://login.saramin.co.kr/", "saramin.co.kr"), true, "a subdomain of a registrable domain");
  assert.equal(ok("https://evil-saramin.co.kr/", "saramin.co.kr"), false, "a suffix that is not a label");
  assert.equal(ok("https://saramin.co.kr.evil.com/", "saramin.co.kr"), false);
  assert.equal(ok("https://evil.com/saramin.co.kr", "saramin.co.kr"), false);
  assert.equal(ok("https://evil.com/?u=saramin.co.kr", "saramin.co.kr"), false);
  assert.equal(ok("https://saramin.co.kr@evil.com/", "saramin.co.kr"), false, "userinfo");
  assert.equal(ok(String.raw`https://evil.com\@saramin.co.kr/`, "saramin.co.kr"), false, "a backslash host");
  assert.equal(ok("https://sаramin.co.kr/", "saramin.co.kr"), false, "a Cyrillic a: punycode differs");
  assert.equal(ok("https://xn--saramin-9fe.co.kr/", "saramin.co.kr"), false);
  assert.equal(ok("http://saramin.co.kr/", "saramin.co.kr"), false, "not https");
  assert.equal(ok("https://saramin.co.kr:8443/", "saramin.co.kr"), false, "a port");
  assert.equal(ok("https://127.0.0.1/", "saramin.co.kr"), false);
  assert.equal(ok("not a url", "saramin.co.kr"), false);
  assert.equal(ok("https://other.saramin.co.kr/", "login.saramin.co.kr"), false, "a bound host covers itself only");
  assert.equal(ok("https://login.saramin.co.kr/", "login.saramin.co.kr"), true);
  assert.equal(ok("https://a.github.io/", "b.github.io"), false);
});
