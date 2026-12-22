-- Google Drive is its own per-user connection, separate from google_integrations (Gmail/Calendar).
-- Tokens are AES-GCM sealed with TOKEN_ENCRYPTION_KEY (AAD "<user_id>|google|v1").
-- Revert:
--   DROP TABLE IF EXISTS google_drive_files;
--   DROP TABLE IF EXISTS google_drive_connections;

CREATE TABLE IF NOT EXISTS google_drive_connections (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    access_ciphertext bytea NOT NULL,
    access_nonce bytea NOT NULL,
    refresh_ciphertext bytea,
    refresh_nonce bytea,
    token_expires_at timestamptz,
    needs_reauth boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS google_drive_files (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    file_id text NOT NULL,
    name text NOT NULL DEFAULT '',
    mime_type text NOT NULL DEFAULT '',
    status text NOT NULL CHECK (status IN ('IMPORTING', 'READY', 'FAILED')),
    picked_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, file_id)
);