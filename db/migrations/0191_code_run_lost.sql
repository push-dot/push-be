-- A Code run lost through our fault costs nothing (services/core-api/src/run-settle.ts).
-- delivers: the run left changes the person can approve. stopped: the person stopped it. Neither kind is free.
-- lost_at, lost_free: when a lost run's price was decided, and whether it was made free.
-- Revert: ALTER TABLE code_run_credits DROP COLUMN delivers, DROP COLUMN stopped, DROP COLUMN lost_at, DROP COLUMN lost_free;
ALTER TABLE code_run_credits
    ADD COLUMN IF NOT EXISTS delivers boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS stopped boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS lost_at timestamptz,
    ADD COLUMN IF NOT EXISTS lost_free boolean;
