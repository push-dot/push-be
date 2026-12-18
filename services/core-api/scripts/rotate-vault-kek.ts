/**
 * K-28: re-wrap every user's vault data key with a new KEK.
 *
 *   DATABASE_URL=postgres://... VAULT_MASTER_KEY=<new> VAULT_MASTER_KEY_PREVIOUS=<old> \
 *   VAULT_KEK_VERSION=2 node --experimental-strip-types services/core-api/scripts/rotate-vault-kek.ts
 *
 * VAULT_MASTER_KEY stays current and VAULT_MASTER_KEY_PREVIOUS is one version older. The data
 * keys and the secrets they encrypt never change, so no secret is re-encrypted.
 */
import { Pool, neonConfig } from "@neondatabase/serverless";
import WebSocket from "ws";

import { recordAuditEvent } from "../src/audit.ts";
import type { Query, Row } from "../src/db.ts";
import { ringFromEnv, rotateKek } from "../src/vault/crypto.ts";

const url = process.env.DATABASE_URL;
const ring = ringFromEnv(process.env);
const target = Number(process.env.VAULT_KEK_TARGET_VERSION ?? process.env.VAULT_KEK_VERSION ?? 1);
if (!url || !ring || !Number.isInteger(target) || target < 1) {
  console.error("DATABASE_URL, VAULT_MASTER_KEY and a positive VAULT_KEK_VERSION are required");
  process.exit(1);
}

neonConfig.webSocketConstructor = WebSocket;
const pool = new Pool({ connectionString: url });
try {
  const query: Query = async (text, params = []) => {
    const result = await pool.query<Row>(text, params);
    return { rows: result.rows, rowCount: result.rowCount ?? result.rows.length };
  };
  const rotated = await rotateKek(query, ring, target);
  await recordAuditEvent(query, {
    eventCode: "vault.kek_rotated",
    trigger: "check",
    step: "vault.rotate",
    actor: { kind: "check" },
    args: { targetVersion: String(target), rotated: String(rotated) },
  });
  console.log(`rotated ${rotated} vault data keys to KEK v${target}`);
} finally {
  await pool.end();
}