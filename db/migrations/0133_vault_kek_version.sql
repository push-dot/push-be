-- K-28: the KEK version that wrapped each user's data key. Rotation re-wraps the DEK only;
-- vault_secrets and site_sessions keep their data-key version.
-- Revert:
--   ALTER TABLE vault_keys DROP COLUMN IF EXISTS kek_version;

ALTER TABLE vault_keys ADD COLUMN IF NOT EXISTS kek_version integer NOT NULL DEFAULT 1;
UPDATE vault_keys SET kek_version = key_version WHERE kek_version IS DISTINCT FROM key_version;