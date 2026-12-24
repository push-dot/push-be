-- 2-1: Code sessions report how their last run ended and when.
-- Revert:
--   ALTER TABLE code.code_sessions DROP COLUMN IF EXISTS ended_at, DROP COLUMN IF EXISTS last_outcome;

ALTER TABLE code.code_sessions ADD COLUMN IF NOT EXISTS last_outcome text CHECK (last_outcome IN ('succeeded','interrupted','cancelled','failed')), ADD COLUMN IF NOT EXISTS ended_at timestamptz;