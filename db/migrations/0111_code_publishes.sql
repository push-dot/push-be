-- Code runs no longer push on their own. A run that commits leaves one publish per session: the diff
-- against the base branch, and a git bundle of the new commits in the ATTACHMENTS R2 bucket
-- (publishes/<owner>/<session>/<id>.bundle). The user approves it (push + pull request) or discards it.
-- A later run replaces the row. Whenever object_key changes or the row goes (approve, discard, replace,
-- session or account delete), the old key is queued in code.code_attachment_purges for the cron.
-- Revert:
--   DROP TABLE code.code_publishes;
--   DROP FUNCTION code.queue_publish_purge();
--   ALTER TABLE code.code_events DROP CONSTRAINT code_events_kind_chk,
--     ADD CONSTRAINT code_events_kind_chk CHECK (kind IN ('token', 'status', 'tool', 'diff', 'done', 'error', 'cancelled'));

CREATE TABLE code.code_publishes (
    session_id uuid PRIMARY KEY REFERENCES code.code_sessions(id) ON DELETE CASCADE,
    id uuid NOT NULL UNIQUE,
    run_id uuid NOT NULL,
    status text NOT NULL,
    repo_full_name text NOT NULL,
    branch text NOT NULL,
    base_branch text NOT NULL,
    commit_sha text NOT NULL,
    title text NOT NULL,
    summary text NOT NULL,
    files jsonb NOT NULL,
    diff text NOT NULL,
    diff_truncated boolean NOT NULL,
    object_key text,
    pr_url text,
    error jsonb,
    idempotency_key text,
    created_at timestamptz NOT NULL,
    published_at timestamptz,
    CONSTRAINT code_publishes_status_chk CHECK (status IN ('PENDING', 'PUBLISHED', 'DISCARDED', 'FAILED')),
    CONSTRAINT code_publishes_files_arr CHECK (jsonb_typeof(files) = 'array')
);

CREATE FUNCTION code.queue_publish_purge() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.object_key IS NOT NULL AND (TG_OP = 'DELETE' OR NEW.object_key IS DISTINCT FROM OLD.object_key) THEN
        INSERT INTO code.code_attachment_purges (object_key) VALUES (OLD.object_key)
        ON CONFLICT (object_key) DO NOTHING;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER code_publishes_purge
AFTER UPDATE OF object_key OR DELETE ON code.code_publishes
FOR EACH ROW EXECUTE FUNCTION code.queue_publish_purge();

ALTER TABLE code.code_events DROP CONSTRAINT code_events_kind_chk,
    ADD CONSTRAINT code_events_kind_chk CHECK (kind IN ('token', 'status', 'tool', 'diff', 'done', 'error', 'cancelled', 'publish_pending'));
