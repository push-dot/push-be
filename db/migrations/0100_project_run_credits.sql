-- Stage 4 of the BYOK coding mode: the credit path reserves credits before a run,
-- settles the tokens the workflow reports (cache reads at 0.1x the input rate, D8),
-- and records which key path the run used. The user's AI key itself is never stored;
-- cli_runs keeps only the Secret name and whether deleting it failed.
-- Revert: DROP TABLE project_run_credits; ALTER TABLE ai_usage DROP COLUMN source,
-- DROP COLUMN cache_read_tokens; ALTER TABLE cli_runs DROP COLUMN key_mode, ...;

ALTER TABLE cli_runs
    ADD COLUMN key_mode text,
    ADD COLUMN secret_name text,
    ADD COLUMN secret_delete_failed boolean NOT NULL DEFAULT false,
    ADD COLUMN cache_read_tokens bigint,
    ADD COLUMN cache_write_tokens bigint,
    ADD CONSTRAINT cli_runs_key_mode_check CHECK (key_mode IN ('CREDIT', 'BYOK'));

ALTER TABLE ai_usage
    ADD COLUMN source text NOT NULL DEFAULT 'chat',
    ADD COLUMN cache_read_tokens int NOT NULL DEFAULT 0;

-- credit_reservations.job_id references ai_jobs, so project runs need their own
-- reservation row keyed by the run. status RESERVED counts against the balance;
-- SETTLED replaces it with the actual charge; RELEASED refunds a run that never ran.
CREATE TABLE project_run_credits (
    run_id uuid PRIMARY KEY REFERENCES cli_runs(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount_micro bigint NOT NULL,
    settled_micro bigint,
    status text NOT NULL DEFAULT 'RESERVED',
    input_tokens bigint,
    output_tokens bigint,
    cache_read_tokens bigint,
    cache_write_tokens bigint,
    managed_key_hash text,
    key_revoked boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    CONSTRAINT project_run_credits_status_check
        CHECK (status IN ('RESERVED', 'SETTLED', 'RELEASED'))
);

CREATE INDEX project_run_credits_reserved_idx
    ON project_run_credits (user_id) WHERE status = 'RESERVED';
