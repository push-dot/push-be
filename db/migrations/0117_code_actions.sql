-- Pending GitHub actions a Code run proposes: merge the session's pull request, open an issue, or post a
-- comment. Nothing reaches GitHub until the user approves one; approve runs it once (core-api holds the
-- token and makes the call), discard closes it. target, merge, result and error are the API's JSON shapes.
-- Revert:
--   DROP TABLE code.code_actions;
--   ALTER TABLE code.code_events DROP CONSTRAINT code_events_kind_chk,
--     ADD CONSTRAINT code_events_kind_chk CHECK (kind IN ('token', 'status', 'tool', 'diff', 'done', 'error', 'cancelled', 'publish_pending'));

CREATE TABLE code.code_actions (
    id uuid PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES code.code_sessions(id) ON DELETE CASCADE,
    type text NOT NULL,
    status text NOT NULL,
    repo_full_name text NOT NULL,
    target jsonb NOT NULL,
    title text,
    body text,
    merge jsonb,
    result jsonb,
    acted_as text,
    error jsonb,
    idempotency_key text,
    created_at timestamptz NOT NULL,
    decided_at timestamptz,
    CONSTRAINT code_actions_type_chk CHECK (type IN ('merge', 'issue', 'comment')),
    CONSTRAINT code_actions_status_chk CHECK (status IN ('PENDING', 'DONE', 'DISCARDED', 'FAILED')),
    CONSTRAINT code_actions_acted_as_chk CHECK (acted_as IN ('user', 'app')),
    CONSTRAINT code_actions_target_obj CHECK (jsonb_typeof(target) = 'object')
);

CREATE INDEX code_actions_session_idx ON code.code_actions (session_id, created_at DESC);

ALTER TABLE code.code_events DROP CONSTRAINT code_events_kind_chk,
    ADD CONSTRAINT code_events_kind_chk CHECK (kind IN ('token', 'status', 'tool', 'diff', 'done', 'error', 'cancelled', 'publish_pending', 'action_pending'));
