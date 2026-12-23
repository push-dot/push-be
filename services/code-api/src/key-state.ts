import type { KeyCompany } from "./models.ts";

/** OK, REFUSED (the company refused it; only saving one again helps), or null without a saved key. */
export type KeyState = "OK" | "REFUSED" | null;

/** Named Query so scripts/sql-check finds the statement sent through it. */
interface Query {
  (text: string, params: Array<unknown>): Promise<Array<{ status?: unknown }>>;
}

/** Whether the user saved an API key of this company. Core checks everything else, and holds the key itself. */
export async function keyState(query: Query, userId: string, company: KeyCompany): Promise<KeyState> {
  const [row] = await query("SELECT status FROM code_api_keys WHERE user_id = $1 AND company = $2", [userId, company]);
  if (!row) {return null;}
  return row.status === "OK" ? "OK" : "REFUSED";
}
