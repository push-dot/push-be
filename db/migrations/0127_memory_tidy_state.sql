-- Track 2-4 (O-45, O-47, O-48, O-50): one nightly memory-tidy run per user. The state row
-- remembers the last run, consecutive model-output failures and whether automatic tidy is off.
-- Revert:
--   DROP TABLE IF EXISTS memory_tidy_state;

CREATE TABLE IF NOT EXISTS memory_tidy_state (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    last_run_at timestamptz,
    failure_count int NOT NULL DEFAULT 0 CONSTRAINT memory_tidy_state_failures_chk
        CHECK (failure_count >= 0),
    disabled_at timestamptz,
    last_error text CONSTRAINT memory_tidy_state_error_chk
        CHECK (last_error IS NULL OR char_length(last_error) <= 200),
    updated_at timestamptz NOT NULL DEFAULT now()
);