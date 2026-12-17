-- GitHub App user authorization (user-to-server tokens), one per Push user. Both tokens are AES-GCM
-- sealed with TOKEN_ENCRYPTION_KEY (AAD "<user_id>|github_user|v1"), like google_integrations.
-- Expiry columns are NULL when the app does not expire user tokens.
-- code_publishes.published_as records whose token pushed an approved publish: 'user' or 'app'.
-- Revert:
--   DROP TABLE github_user_tokens;
--   ALTER TABLE code.code_publishes DROP COLUMN published_as;

CREATE TABLE github_user_tokens (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    github_login text,
    access_ciphertext bytea NOT NULL,
    access_nonce bytea NOT NULL,
    access_expires_at timestamptz,
    refresh_ciphertext bytea,
    refresh_nonce bytea,
    refresh_expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT github_user_tokens_refresh_pair CHECK ((refresh_ciphertext IS NULL) = (refresh_nonce IS NULL))
);

ALTER TABLE code.code_publishes ADD COLUMN published_as text,
    ADD CONSTRAINT code_publishes_published_as_chk CHECK (published_as IN ('user', 'app'));
