-- When the device push for a notification was sent. NULL means not sent yet, so a retried
-- notify job sends the push once and never twice.
-- Revert:
--   ALTER TABLE notifications DROP COLUMN IF EXISTS pushed_at;

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS pushed_at timestamptz;
