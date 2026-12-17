import assert from "node:assert/strict";
import { test } from "node:test";

import { sealWithEphemeral } from "../src/sealed-box.ts";

// Known-answer vector produced by libsodium (PyNaCl): crypto_box_easy(message, nonce, pk, esk)
// with nonce = BLAKE2b-192(epk || pk); the sealed layout is epk || MAC || ciphertext.
const VECTOR = {
  "recipientPublic": "B6N8vBQgk8i3VdwbEOhstCY3StFqqFPtC9/AsrhtHHw=",
  "ephemeralSecret": "ZWZnaGlqa2xtbm9wcXJzdHV2d3h5ent8fX5/gIGCg4Q=",
  "message": "UFVTSF9VU0VSX0FOVEhST1BJQ19LRVk9c2stYW50LXRlc3QtMTIzNDU2Nzg5MA==",
  "sealed": "VxR2nRFr92Q2rnS8eT0sMK0ZA8WaxSc4BcfiaYtBDDZtJJin+Q4xFswTrAdgd+PDcctwKlxQz0NIo3r9nT/svKYkuMzN1tqR/Pc9sOnZ9YvWo0Nl/COtasbI9jDrcA=="
} as const;

const bytes = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, "base64"));

test("sealWithEphemeral matches libsodium crypto_box_seal", async () => {
  const sealed = await sealWithEphemeral(bytes(VECTOR.recipientPublic), bytes(VECTOR.message), bytes(VECTOR.ephemeralSecret));
  assert.equal(Buffer.from(sealed).toString("base64"), VECTOR.sealed);
});
