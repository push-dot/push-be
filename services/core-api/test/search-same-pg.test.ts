// The profile search matches through one branch per column. Each statement it sends is run again with the former
// single OR in place of the branches, in one snapshot: same rows, same order, same total. BILLING_PG_URL.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Row } from "../src/db.ts";
import { searchFields } from "../src/hangul.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

const like = (column: string, value: string): string => `${column} ILIKE '%' || ${value} || '%' ESCAPE '\\'`;
const formerMatch = (raw: number): string => {
  const [q, cho, jamo, hangul, hangulJamo] = [0, 1, 2, 3, 4].map((at) => `$${raw + at}`);
  return `(${like("u.display_name", q)} OR ${like("p.headline", q)} OR ${like("p.search_text", q)}
    OR (${cho} <> '' AND p.search_choseong LIKE '%' || ${cho} || '%' ESCAPE '\\')
    OR (${jamo} <> '' AND p.search_jamo LIKE ${jamo} || '%' ESCAPE '\\')
    OR (${hangul} <> '' AND (${like("u.display_name", hangul)} OR p.search_jamo LIKE ${hangulJamo} || '%' ESCAPE '\\')))`;
};

/** The statement as it was: the branches, from `p.user_id IN (SELECT` to its closing parenthesis, become the OR. */
const former = (sql: string): string => {
  const at = sql.indexOf("p.user_id IN (SELECT sn.user_id");
  assert.ok(at >= 0, "no branches in the statement");
  let end = sql.indexOf("(", at);
  for (let depth = 0; end < sql.length; end += 1) {
    depth += sql[end] === "(" ? 1 : sql[end] === ")" ? -1 : 0;
    if (depth === 0) {break;}
  }
  const raw = /su\.display_name ILIKE '%' \|\| \$(\d+)/.exec(sql);
  return sql.slice(0, at) + formerMatch(Number(raw?.[1])) + sql.slice(end + 1);
};

const WORDS = ["채용", "면접", "이력서", "개발자", "디자인", "최영준", "김민지", "회사", "Backend", "frontend", "React", "design", "100%", "snake_case", "합격 후기", "포트폴리오"];
const word = (i: number): string => WORDS[i % WORDS.length];
const QUERIES = [
  "채용", "면접", "이력서", "개발자", "디자인", "최영준", "김민지", "회사", "합격", "포트", "ㅊㅇ", "ㅊㅇㅈ", "ㄱㅁㅈ", "ㅇㄹㅅ", "ㅁㅈ",
  "채ㅇ", "면저", "이력ㅅ", "개바", "최여", "Backend", "back", "react", "DESIGN", "front", "100%", "%", "_", "e_c", "0%",
  "coeh", "wkdgml", "aus", "rofrt", "합격 후기", "개발자 면접", "없는말없는말", "a", "가", "snake",
];

let db: BotsPg | undefined;
let viewer: Person;
before(async () => {
  if (!URL_) {return;}
  db = await botsPg(URL_);
  viewer = await db.person("FREE");
  for (let i = 0; i < 200; i += 1) {
    const person = await db.person("FREE");
    const name = `${word(i + 5)} ${i}`;
    const headline = `${word(i)} ${word(i * 3 + 1)}`;
    const fields = searchFields(`${name} ${headline} ${word(i * 7 + 2)}`);
    await db.pg.query("UPDATE users SET display_name = $2 WHERE id = $1", [person.id, name]);
    await db.pg.query(
      "INSERT INTO profiles (user_id, headline, search_text, search_choseong, search_jamo, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, now(), now() - $6 * interval '1 minute')",
      // Some rows have a headline or a name that the stored search text does not hold.
      [person.id, i % 17 === 0 ? `${word(i + 9)} only here` : headline, i % 13 === 0 ? "" : fields.text, fields.choseong, fields.jamo, i % 50]);
    if (i % 19 === 0) {await db.pg.query("INSERT INTO user_settings (user_id, profile_public) VALUES ($1, false)", [person.id]);}
    if (i % 23 === 0) {await db.pg.query("INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)", [i % 2 ? person.id : viewer.id, i % 2 ? viewer.id : person.id]);}
    if (i % 29 === 0) {await db.pg.query("UPDATE users SET deletion_requested_at = now() WHERE id = $1", [person.id]);}
  }
});
after(async () => { await db?.close(); });

/** What the route sends, run again beside the former statement, in one snapshot so that other tests cannot move the rows. */
const searched = async (path: string): Promise<{ found: number; cursor: string | null }> => {
  const sent: Array<{ sql: string; params: Array<unknown> }> = [];
  const real = db!.pg.query;
  db!.pg.query = (sql, params = []) => {
    if (sql.includes(" IN (SELECT sn.user_id ")) {sent.push({ sql, params });}
    return real(sql, params);
  };
  let answer: Awaited<ReturnType<BotsPg["call"]>>;
  try {
    answer = await db!.call(viewer, "GET", path);
  } finally {
    db!.pg.query = real;
  }
  assert.equal(answer.status, 200, path);
  assert.equal(sent.length, 2, `${path}: the list and its total`);
  await db!.pg.transaction!(async (q) => {
    await q("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    for (const { sql, params } of sent) {
      const [now, then]: Array<Array<Row>> = [(await q(sql, params)).rows, (await q(former(sql), params)).rows];
      assert.deepEqual(now, then, path);
    }
  });
  const body: { data?: Array<unknown>; page?: { nextCursor: string | null } } = answer.body;
  return { found: body.data?.length ?? 0, cursor: body.page?.nextCursor ?? null };
};

test("profile search answers as the former statement did, for 40 searches, both sorts, two pages", skip, async () => {
  let found = 0;
  let secondPages = 0;
  for (const q of QUERIES) {
    for (const sort of ["relevance", "latest"]) {
      const path = `/search?type=people&sort=${sort}&limit=5&q=${encodeURIComponent(q)}`;
      const first = await searched(path);
      found += first.found;
      if (first.cursor) {
        await searched(`${path}&cursor=${encodeURIComponent(first.cursor)}`);
        secondPages += 1;
      }
    }
  }
  assert.ok(QUERIES.length === 40 && found > 200 && secondPages > 30, `${found} rows, ${secondPages} second pages`);
});
