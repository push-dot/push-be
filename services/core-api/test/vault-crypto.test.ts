import assert from "node:assert/strict";
import { test } from "node:test";

import type { Query, Row } from "../src/db.ts";
import { base64ToBytes } from "../src/crypto.ts";
import { dataKeyOf, keyAad, openFields, rotateKek, sealFields, secretAad } from "../src/vault/crypto.ts";

const MASTER = Buffer.alloc(32, 7).toString("base64");
const OTHER_MASTER = Buffer.alloc(32, 9).toString("base64");
const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const keyTable = () => {
  const rows = new Map<string, Row>();
  const query: Query = async (sql, params = []) => {
    if (sql.startsWith("SELECT encode(wrapped_key")) {
      const row = rows.get(String(params[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO vault_keys")) {
      rows.set(String(params[0]), {
        wrapped_key: String(params[1]), nonce: String(params[2]),
        key_version: Number(params[3]), kek_version: Number(params[4] ?? params[3]),
      });
      return { rows: [{ user_id: String(params[0]) }], rowCount: 1 };
    }
    if (sql.startsWith("SELECT user_id FROM vault_keys WHERE kek_version")) {
      const target = Number(params[0]);
      const found = [...rows].flatMap(([id, row]) =>
        (Number(row.kek_version ?? row.key_version) !== target ? [{ user_id: id }] : []));
      return { rows: found, rowCount: found.length };
    }
    if (sql.startsWith("UPDATE vault_keys SET wrapped_key")) {
      const row = rows.get(String(params[0]));
      if (!row) {return { rows: [], rowCount: 0 };}
      rows.set(String(params[0]), {
        ...row, wrapped_key: String(params[1]), nonce: String(params[2]), kek_version: Number(params[3]),
      });
      return { rows: [{ user_id: String(params[0]) }], rowCount: 1 };
    }
    throw new Error("unexpected sql");
  };
  return { query, rows };
};

test("a data key is made once per user, wrapped, and never stored in the clear", async () => {
  const { query, rows } = keyTable();
  const first = await dataKeyOf(query, MASTER, USER, true);
  const again = await dataKeyOf(query, MASTER, USER, false);
  assert.ok(first && again);
  assert.equal(rows.size, 1);
  const stored = rows.get(USER);
  assert.equal(base64ToBytes(String(stored?.wrapped_key)).length, 32 + 16, "key plus tag");
  assert.equal(first.version, 1);
  const sealed = await sealFields(first.key, first.version, secretAad(USER, "s1", "login", "saramin.co.kr"), { password: "pw-VALUE-1" });
  const opened = await openFields(again.key, secretAad(USER, "s1", "login", "saramin.co.kr"), sealed.ciphertext, sealed.nonce);
  assert.deepEqual(opened, { password: "pw-VALUE-1" });
  assert.equal(await dataKeyOf(query, MASTER, OTHER, false), null, "no key is made on a read");
});

test("a secret opens only with its user, id, kind and domain, and the key only with its master", async () => {
  const { query } = keyTable();
  const key = await dataKeyOf(query, MASTER, USER, true);
  assert.ok(key);
  const aad = secretAad(USER, "s1", "login", "saramin.co.kr");
  const sealed = await sealFields(key.key, key.version, aad, { password: "pw-VALUE-2" });
  assert.equal(Buffer.from(base64ToBytes(sealed.ciphertext)).includes("pw-VALUE-2"), false);
  for (const wrong of [secretAad(OTHER, "s1", "login", "saramin.co.kr"), secretAad(USER, "s2", "login", "saramin.co.kr"),
    secretAad(USER, "s1", "otp", "saramin.co.kr"), secretAad(USER, "s1", "login", "jobkorea.co.kr"), secretAad(USER, "s1", "login", null)]) {
    await assert.rejects(openFields(key.key, wrong, sealed.ciphertext, sealed.nonce), /internal error/);
  }
  assert.equal(keyAad(USER, 1), `${USER}|vault-key|v1`);
  await assert.rejects(dataKeyOf(query, OTHER_MASTER, USER, false), /internal error/);
});

test("without VAULT_MASTER_KEY the vault is not configured", async () => {
  const { query } = keyTable();
  for (const missing of [undefined, "", "  "]) {
    await assert.rejects(dataKeyOf(query, missing, USER, true), (error: Error & { status?: number; code?: string }) => error.status === 503 && error.code === "NOT_CONFIGURED");
  }
});


test("KEK rotation re-wraps the data key and leaves every secret readable", async () => {
  const { query, rows } = keyTable();
  const first = await dataKeyOf(query, MASTER, USER, true);
  assert.ok(first);
  const aad = secretAad(USER, "s1", "login", "saramin.co.kr");
  const sealed = await sealFields(first.key, first.version, aad, { password: "hunter2" });
  const ring = {
    current: 2,
    keys: [{ version: 1, raw: MASTER }, { version: 2, raw: OTHER_MASTER }],
  };
  assert.equal(await rotateKek(query, ring, 2), 1);
  assert.equal(rows.get(USER)?.kek_version, 2);
  const rotated = await dataKeyOf(query, ring, USER, false);
  assert.ok(rotated);
  assert.deepEqual(await openFields(rotated.key, aad, sealed.ciphertext, sealed.nonce), { password: "hunter2" });
  assert.equal(await rotateKek(query, ring, 2), 0, "already rotated");
  await assert.rejects(dataKeyOf(query, MASTER, USER, false), /internal error/, "the old KEK cannot unwrap it");
});
