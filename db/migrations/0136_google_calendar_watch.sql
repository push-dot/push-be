-- Track 6-2 (N-70): Google Calendar webhook channels and the changes they report.
-- Changes stay unprocessed until the P9 event-trigger track turns them into cards.
-- Revert:
--   DROP TABLE IF EXISTS calendar_changes;
--   DROP TABLE IF EXISTS google_calendar_channels;

CREATE TABLE IF NOT EXISTS google_calendar_channels (
    channel_id text PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    resource_id text NOT NULL DEFAULT '',
    token_hash text NOT NULL,
    expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_google_calendar_channels_user
    ON google_calendar_channels (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS calendar_changes (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel_id text NOT NULL,
    resource_state text NOT NULL DEFAULT '',
    message_number bigint,
    received_at timestamptz NOT NULL,
    processed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_calendar_changes_unprocessed
    ON calendar_changes (user_id, received_at DESC) WHERE processed_at IS NULL;