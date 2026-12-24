-- Card billing keys that a new card or plan replaced, or whose first charge did not go through. The hourly job deletes
-- them at Toss and then here (endOldKeys in services/core-api/src/routes/toss-billing.ts). toss_billing keeps the key in use.
-- Sealed the same way as toss_billing.billing_key_enc. tried_at: the last attempt that did not end the row.
-- Revert: DROP TABLE toss_old_keys;
CREATE TABLE IF NOT EXISTS toss_old_keys (
    billing_key_enc text PRIMARY KEY,
    company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL,
    tried_at timestamptz
);
