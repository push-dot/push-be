-- B2-3: remember why a refresh token was revoked so /auth/refresh can answer a stable reason code.
-- Revert:
--   ALTER TABLE refresh_tokens DROP COLUMN IF EXISTS revoked_reason;

ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS revoked_reason text;