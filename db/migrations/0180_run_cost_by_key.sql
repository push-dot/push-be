-- A Code or project run is charged what OpenRouter reports for the run's own key. That number is final only some seconds
-- after the run ended, so the end of a run and its charge are two steps: ended_at marks the first, status SETTLED the second.
-- limit_micro keeps the amount held at the start (the most a run can cost) while amount_micro, the hold, shrinks at the end.
-- table_micro and container_micro are micro-USD: the model cost by the price table (used when no cost is reported) and the container time.
-- A deleted Code session no longer takes the open charge of its last run with it; the row holds no text.
-- Revert: ALTER TABLE code_run_credits DROP COLUMN ended_at, DROP COLUMN limit_micro, DROP COLUMN table_micro, DROP COLUMN container_micro;
--         the same for project_run_credits.
ALTER TABLE code_run_credits
    ADD COLUMN IF NOT EXISTS ended_at timestamptz,
    ADD COLUMN IF NOT EXISTS limit_micro bigint,
    ADD COLUMN IF NOT EXISTS table_micro bigint,
    ADD COLUMN IF NOT EXISTS container_micro bigint,
    ALTER COLUMN session_id DROP NOT NULL,
    DROP CONSTRAINT IF EXISTS code_run_credits_session_id_fkey,
    ADD CONSTRAINT code_run_credits_session_id_fkey FOREIGN KEY (session_id) REFERENCES code.code_sessions(id) ON DELETE SET NULL;

ALTER TABLE project_run_credits
    ADD COLUMN IF NOT EXISTS ended_at timestamptz,
    ADD COLUMN IF NOT EXISTS limit_micro bigint,
    ADD COLUMN IF NOT EXISTS table_micro bigint,
    ADD COLUMN IF NOT EXISTS container_micro bigint;
