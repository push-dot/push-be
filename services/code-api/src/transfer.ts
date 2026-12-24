export interface TransferState {
  agreed: boolean;
  /** The notice version the user still has to confirm; null when theirs is current. */
  needs: string | null;
}

/** Named Query so scripts/sql-check finds the statement sent through it. */
interface Query {
  (text: string, params: Array<unknown>): Promise<Array<{ agreed?: unknown; needs?: unknown }>>;
}

/** The user's stored agreement to the AI transfer notice. */
export async function transferState(query: Query, userId: string): Promise<TransferState> {
  const [row] = await query("SELECT ai_transfer_at IS NOT NULL AS agreed, ai_transfer_needs(ai_transfer_version) AS needs FROM user_consents WHERE user_id = $1", [userId]);
  return { agreed: row?.agreed === true, needs: typeof row?.needs === "string" ? row.needs : null };
}
