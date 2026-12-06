-- Stage 3 of the BYOK coding mode: a run can execute in the user's GitHub Actions
-- instead of a device CLI. New columns carry the repository, the workflow run and the
-- token usage that stage 4 settles. application_id, working_directory and executable
-- are device-CLI concepts, so they become nullable for GITHUB_ACTIONS runs.
-- The user's AI key is never stored: only the secret name is used by the workflow.
-- Revert: ALTER TABLE cli_runs DROP COLUMN runner, ... ; SET NOT NULL back on the
-- three columns after deleting GITHUB_ACTIONS rows; drop the blueprint and evidence
-- columns.

ALTER TABLE cli_runs
    ALTER COLUMN application_id DROP NOT NULL,
    ALTER COLUMN working_directory DROP NOT NULL,
    ALTER COLUMN executable DROP NOT NULL,
    ADD COLUMN runner text NOT NULL DEFAULT 'DEVICE_CLI',
    ADD COLUMN repo_full_name text,
    ADD COLUMN workflow_run_id bigint,
    ADD COLUMN run_url text,
    ADD COLUMN pr_url text,
    ADD COLUMN input_tokens bigint,
    ADD COLUMN output_tokens bigint,
    ADD COLUMN credit_used bigint,
    ADD CONSTRAINT cli_runs_runner_check CHECK (runner IN ('DEVICE_CLI', 'GITHUB_ACTIONS'));

CREATE UNIQUE INDEX cli_runs_workflow_run_idx ON cli_runs (workflow_run_id)
    WHERE workflow_run_id IS NOT NULL;

ALTER TABLE project_evidence
    ADD COLUMN run_url text,
    ADD COLUMN artifact_id bigint,
    ADD COLUMN artifact_sha256 text;

ALTER TABLE project_blueprints
    ADD COLUMN repo_id bigint,
    ADD COLUMN repo_full_name text,
    ADD COLUMN repo_visibility text,
    ADD COLUMN repo_default_branch text,
    ADD COLUMN repo_registered_at timestamptz,
    ADD CONSTRAINT project_blueprints_repo_visibility_check
        CHECK (repo_visibility IN ('PUBLIC', 'PRIVATE'));
