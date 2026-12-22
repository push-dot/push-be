-- OAuth tokens that must be revoked after a disconnect, retried hourly until Google confirms.
-- Notion columns hold the refresh token and reauth state for the reconnect flow.
-- Revert:
--   ALTER TABLE notion_connections DROP COLUMN IF EXISTS needs_reauth, DROP COLUMN IF EXISTS refresh_ciphertext, DROP COLUMN IF EXISTS refresh_nonce;
--   DROP TABLE IF EXISTS oauth_revocations;

CREATE TABLE IF NOT EXISTS oauth_revocations (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider text NOT NULL CHECK (provider IN ('google', 'notion')),
    token_ciphertext bytea NOT NULL,
    token_nonce bytea NOT NULL,
    attempts int NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_oauth_revocations_next_attempt
    ON oauth_revocations (next_attempt_at);

ALTER TABLE notion_connections
    ADD COLUMN IF NOT EXISTS needs_reauth boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS refresh_ciphertext bytea,
    ADD COLUMN IF NOT EXISTS refresh_nonce bytea;
