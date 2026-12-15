-- One Code run (one message the agent works on) reserves credits before it calls a model and
-- settles the tokens it used at that model's price. project_run_credits.run_id references cli_runs,
-- so Code runs keep their own reservation rows. RESERVED counts against the balance like the others.
-- Revert: DROP TABLE code_run_credits;

CREATE TABLE code_run_credits (
    run_id uuid PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES code.code_sessions(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    model text NOT NULL,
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
    CONSTRAINT code_run_credits_status_check
        CHECK (status IN ('RESERVED', 'SETTLED', 'RELEASED'))
);

CREATE INDEX code_run_credits_reserved_idx
    ON code_run_credits (user_id, created_at) WHERE status = 'RESERVED';
