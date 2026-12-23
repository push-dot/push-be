-- The 5 hour and weekly limits of Code (services/core-api/src/code-limits.ts). A run keeps the start of the two windows it
-- counts in, so a run that never started or cost nothing opens no window. from_purchased: the limit was used up when the run
-- started and it took purchased credits, which no limit counts; it opens no window (both NULL).
-- Revert: DROP INDEX code_run_credits_recent_idx; ALTER TABLE code_run_credits DROP COLUMN five_hours_from,
--         DROP COLUMN week_from, DROP COLUMN from_purchased;
ALTER TABLE code_run_credits
    ADD COLUMN IF NOT EXISTS five_hours_from timestamptz,
    ADD COLUMN IF NOT EXISTS week_from timestamptz,
    ADD COLUMN IF NOT EXISTS from_purchased boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS code_run_credits_recent_idx ON code_run_credits (user_id, created_at);
