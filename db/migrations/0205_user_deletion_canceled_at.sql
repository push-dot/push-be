-- When a sign-in last took back a requested account deletion. The sign-in answer says so for 10 minutes.
-- Revert: ALTER TABLE users DROP COLUMN deletion_canceled_at;
ALTER TABLE users ADD COLUMN deletion_canceled_at timestamptz;
