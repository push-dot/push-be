-- A person who agreed to the AI transfer notice 2.0 may decline a later one; the agreement to 2.0 stays.
-- Revert: ALTER TABLE user_consents DROP COLUMN IF EXISTS ai_transfer_declined_version, DROP COLUMN IF EXISTS ai_transfer_declined_at;
ALTER TABLE user_consents
    ADD COLUMN IF NOT EXISTS ai_transfer_declined_version text,
    ADD COLUMN IF NOT EXISTS ai_transfer_declined_at timestamptz;
