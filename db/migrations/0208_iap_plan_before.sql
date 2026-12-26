-- The granted plan a test purchase covers, to give it back at the end. Null for every real purchase.
ALTER TABLE iap_subscriptions ADD COLUMN IF NOT EXISTS plan_before text;
ALTER TABLE iap_subscriptions ADD COLUMN IF NOT EXISTS period_ends_before timestamptz;
