import assert from "node:assert/strict";
import { test } from "node:test";

import vectors from "../sensitive-number-vectors.json" with { type: "json" };
import { maskSensitive, maskSensitiveNumbers, maskSensitiveNumbersInJson } from "../src/sensitive-numbers.ts";

const NOW = new Date(`${vectors.today}T00:00:00Z`);

for (const { text, masked, kinds } of vectors.masked) {
  test(`masked ${kinds.join("+")}: ${JSON.stringify(text)}`, () => {
    assert.deepEqual(maskSensitive(text, NOW), { text: masked, kinds });
    assert.equal(maskSensitiveNumbers(masked, NOW), masked);
    assert.equal(Array.from(maskSensitiveNumbers(text, NOW)).length, Array.from(masked).length);
  });
}

for (const text of vectors.kept) {
  test(`kept: ${JSON.stringify(text)}`, () => assert.deepEqual(maskSensitive(text, NOW), { text, kinds: [] }));
}

// Addresses of job sites the service knows, as they stand in this repository.
for (const address of [
  "http://saramin.co.kr/",
  "https://saramin.co.kr:8443/",
  "https://login.saramin.co.kr/",
  "https://www.saramin.co.kr/login",
  "https://jobkorea.co.kr/login",
  "https://groupby.kr/positions/10761",
  "https://www.rallit.com/positions/4474",
  "https://www.linkedin.com/jobs/view/1",
  "https://linkedin.com/in/seojun-kim",
]) {
  test(`a job site address is unchanged: ${address}`, () => assert.equal(maskSensitiveNumbers(address, NOW), address));
}

test("an id a program made stays, though its digits read as a number", () => {
  for (const id of ["d99e095f-0798-4570-8392-1765fd4189e8", "50110758-7583-4cb5-9979-5822c4c000cc", "7f2a9177-1019-4727-9758-cc9ce4cf538b"]) {assert.equal(maskSensitiveNumbers(`문서 ${id}`, NOW), `문서 ${id}`);}
});

test("a lone surrogate does not break it", () => {
  assert.equal(maskSensitiveNumbers("\ud800 900101-1234567 \udc00", NOW), "\ud800 900101-1****** \udc00");
});

test("strings inside JSON are masked and numbers stay numbers", () => {
  assert.equal(
    maskSensitiveNumbersInJson(String.raw`{"a":["줄\n9001011234567",9001011234567,null],"b":{"c":true},"id":"900101-1234567"}`, new Set(["id"])),
    String.raw`{"a":["줄\n9001011******",9001011234567,null],"b":{"c":true},"id":"900101-1234567"}`,
  );
  for (const raw of [`{"n": 1.0, "id": "abc"}`, "900101-1234567 {", ""]) {assert.equal(maskSensitiveNumbersInJson(raw), raw);}
});

// Five times the limit a text of 1 MB must hold, so a busy runner is not a failure and square work still is.
for (const [name, unit] of [["digits and hyphens", "900101-12-"], ["blanks", "1 "], ["long blanks", " ".repeat(99) + "1"], ["Korean text", "경력 3년차 개발자예요. 2026년에 시작했어요. "], ["one link", "https://a.example/?q=1&"], ["many links", "https://a.example/1 "]]) {
  test(`1 MB of ${name} is searched in linear time`, () => {
    const text = unit.repeat(Math.ceil(1_000_000 / unit.length));
    const started = process.cpuUsage();
    maskSensitiveNumbers(text);
    const spent = process.cpuUsage(started);
    assert.ok((spent.user + spent.system) / 1000 < 750, `${(spent.user + spent.system) / 1000} ms`);
  });
}
