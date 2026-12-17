-- Files and images a user attaches to a Code message (the composer's plus button). Uploaded first,
-- then named by id on the message that uses them; the runner copies them into the session workspace.
-- A message or session that goes away frees its files for another message (SET NULL), so a start that
-- failed and was rolled back does not lose the upload.
-- Revert: DROP TABLE code.code_attachments;

CREATE TABLE code.code_attachments (
    id uuid PRIMARY KEY,
    owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id uuid REFERENCES code.code_sessions(id) ON DELETE SET NULL,
    message_id uuid REFERENCES code.code_messages(id) ON DELETE SET NULL,
    name text NOT NULL,
    media_type text NOT NULL,
    kind text NOT NULL,
    size_bytes integer NOT NULL,
    content bytea NOT NULL,
    created_at timestamptz NOT NULL,
    CONSTRAINT code_attachments_kind_check CHECK (kind IN ('image', 'pdf', 'text')),
    CONSTRAINT code_attachments_size_check CHECK (size_bytes > 0 AND size_bytes <= 10485760)
);

CREATE INDEX code_attachments_owner_idx ON code.code_attachments (owner_user_id, created_at);
CREATE INDEX code_attachments_message_idx ON code.code_attachments (message_id) WHERE message_id IS NOT NULL;
CREATE INDEX code_attachments_session_idx ON code.code_attachments (session_id) WHERE message_id IS NOT NULL;
