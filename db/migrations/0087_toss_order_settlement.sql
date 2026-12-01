-- A paid order keeps what settling it needs, so the renewal job can settle one whose request failed after the charge.
-- checked_at rotates open orders through the settle batch so a run of unsettleable ones cannot starve newer orders.
-- Idempotent.
ALTER TABLE toss_orders ADD COLUMN IF NOT EXISTS period_start timestamptz;
ALTER TABLE toss_orders ADD COLUMN IF NOT EXISTS billing_key_enc text;
ALTER TABLE toss_orders ADD COLUMN IF NOT EXISTS checked_at timestamptz;
CREATE INDEX IF NOT EXISTS toss_orders_unsettled_idx ON toss_orders (checked_at NULLS FIRST, created_at) WHERE status = 'PENDING';
