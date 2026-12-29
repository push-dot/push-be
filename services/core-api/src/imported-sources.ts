import { maskSensitiveNumbers } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { one, query } from "./db.ts";
import type { Query } from "./db.ts";
import { sha256Hex } from "./http.ts";

export type ImportedProvider = "GOOGLE_DRIVE" | "NOTION";

export type ImportedSourceInput = {
  userId: string;
  provider: ImportedProvider;
  externalId: string;
  title: string;
  text: string;
  url?: string | null;
  now: Date;
  untitled?: string;
};

/**
 * Store a Drive/Notion document as a RAG source, never as a user_memory (D-04, D-11).
 * The extracted text goes in ocr_text so read_source can index it without a file object.
 */
export const storeImportedSource = async (q: Query, input: ImportedSourceInput): Promise<string> => {
  const text = maskSensitiveNumbers(input.text).slice(0, 1_000_000);
  const title = (maskSensitiveNumbers(input.title).trim() || input.untitled || "제목 없음").slice(0, 200);
  const sha = await sha256Hex(text);
  const size = new TextEncoder().encode(text).length;
  const url = input.url?.trim() || null;
  const path = url || `${input.provider.toLowerCase()}://${input.externalId}`;
  const row = await one(q, `INSERT INTO sources (
      id, user_id, file_name, mime_type, size, sha256, path, status, origin,
      created_at, ocr_text, text_quality, external_id, external_url)
    VALUES ($1,$2,$3,'text/plain',$4,$5,$6,'STORED',$7,$8,$9,'READABLE',$10,$11)
    ON CONFLICT (user_id, origin, external_id) WHERE external_id IS NOT NULL
    DO UPDATE SET file_name = EXCLUDED.file_name, size = EXCLUDED.size,
      sha256 = EXCLUDED.sha256, path = EXCLUDED.path, ocr_text = EXCLUDED.ocr_text,
      text_quality = 'READABLE', external_url = EXCLUDED.external_url
    RETURNING id`, [
    crypto.randomUUID(), input.userId, title, size, sha, path, input.provider,
    input.now.toISOString(), text, input.externalId, url,
  ]);
  if (!row) {throw new Error("imported source was not stored");}
  return String(row.id);
};

/** Disconnect cleanup: deleting the source rows also removes their rag_nodes through the trigger. */
export const deleteImportedSources = async (
  q: Query,
  userId: string,
  provider: ImportedProvider,
): Promise<number> => {
  const deleted = await query(q, "DELETE FROM sources WHERE user_id = $1 AND origin = $2", [userId, provider]);
  return deleted.rowCount;
};