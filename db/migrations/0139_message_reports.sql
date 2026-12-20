-- App Store 1.2: a user reports an AI answer. One report per user and message.
--
-- Revert:
--   DROP TABLE IF EXISTS message_reports;

CREATE TABLE IF NOT EXISTS message_reports (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    reason text NOT NULL,
    note text,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT message_reports_reason_chk CHECK (reason IN ('harmful','wrong','other')),
    CONSTRAINT message_reports_note_chk CHECK (note IS NULL OR char_length(note) <= 500),
    CONSTRAINT message_reports_user_message_uniq UNIQUE (user_id, message_id)
);