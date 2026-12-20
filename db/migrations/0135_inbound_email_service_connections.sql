-- Track 6-2 (F-36, F-10): inbound email aliases and the Bot service-connection registry.
-- Aliases are random and only their SHA-256 hash is stored, so the address never reveals a user id.
-- Revert:
--   DROP TABLE IF EXISTS bot_service_connections;
--   DROP TABLE IF EXISTS inbound_emails;
--   DROP TABLE IF EXISTS user_email_aliases;

CREATE TABLE IF NOT EXISTS user_email_aliases (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    alias_hash text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    rotated_at timestamptz
);

CREATE TABLE IF NOT EXISTS inbound_emails (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    alias_hash text NOT NULL,
    sender text NOT NULL DEFAULT '',
    subject text NOT NULL DEFAULT '',
    snippet text NOT NULL DEFAULT '',
    body_text text NOT NULL DEFAULT '',
    message_id text,
    received_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inbound_emails_user_received
    ON inbound_emails (user_id, received_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS inbound_emails_dedupe
    ON inbound_emails (user_id, message_id) WHERE message_id IS NOT NULL;

-- The four F-10 connection targets. P9 event triggers read this registry; this phase only
-- registers the targets and their per-Bot on/off state.
CREATE TABLE IF NOT EXISTS bot_service_connections (
    bot_id uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    service text NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (bot_id, service),
    CONSTRAINT bot_service_connections_service_chk
        CHECK (service IN ('GMAIL', 'GOOGLE_CALENDAR', 'GOOGLE_DRIVE', 'EMAIL'))
);