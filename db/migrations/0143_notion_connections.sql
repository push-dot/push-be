-- K-07: per-user Notion OAuth connections replace the shared NOTION_API_TOKEN.
-- Access tokens are AES-GCM sealed with TOKEN_ENCRYPTION_KEY (AAD "<user_id>|notion|v1").
-- Revert:
--   DROP TABLE IF EXISTS notion_page_selections;
--   DROP TABLE IF EXISTS notion_connections;

CREATE TABLE IF NOT EXISTS notion_connections (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    workspace_id text,
    notion_bot_id text,
    access_ciphertext bytea NOT NULL,
    access_nonce bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notion_page_selections (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    page_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, page_id)
);