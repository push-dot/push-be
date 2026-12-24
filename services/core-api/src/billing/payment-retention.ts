import type { Query } from "../db.ts";

// D6: 전자상거래법 5-year retention of payment records after the owner is gone
export const sweepPaymentRecords = async (q: Query): Promise<void> => {
  await q("DELETE FROM iap_subscriptions WHERE user_id IS NULL AND detached_at < now() - interval '5 years'");
  await q("DELETE FROM toss_orders WHERE company_id IS NULL AND detached_at < now() - interval '5 years'");
  await q("DELETE FROM billing_ledger WHERE user_id IS NULL AND company_id IS NULL AND created_at < now() - interval '5 years'");
};