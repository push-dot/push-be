-- GitHub App installations, one per installation. The server stores installation_id and no token (D2):
-- installation tokens are minted from GITHUB_APP_PRIVATE_KEY and never persisted.
-- Uninstalling sets deleted_at (DELETE /integrations/github or the installation.deleted webhook);
-- reinstalling the same installation revives the row.
-- Revert: DROP TABLE github_installations;

CREATE TABLE github_installations (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    installation_id bigint PRIMARY KEY,
    account_login text,
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
);

CREATE INDEX github_installations_user_idx ON github_installations (user_id) WHERE deleted_at IS NULL;
