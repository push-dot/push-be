-- O-210: a revoked or expired Google refresh token needs the user to reconnect, not a retry.
-- Revert:
--   ALTER TABLE google_integrations DROP COLUMN IF EXISTS needs_reauth;

ALTER TABLE google_integrations
    ADD COLUMN IF NOT EXISTS needs_reauth boolean NOT NULL DEFAULT false;