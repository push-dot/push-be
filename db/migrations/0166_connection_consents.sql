-- 1. The user agrees to a connection before the OAuth link is given (Calendar, Drive, Notion). One live row per
--    service; a disconnect sets withdrawn_at and keeps the row as the record.
--    A new wording is a new version: its migration must set withdrawn_at on the rows of the old version.
-- 2. connection_consented() is the one rule for reading imported material: rows the user made always pass, imported
--    rows only while the consent is live.
-- 3. GitHub user grants are revoked through the same retry queue when the account is deleted.
-- 4. The sign-up keeps the terms version its screen showed.
-- Revert:
--   ALTER TABLE email_signups DROP COLUMN IF EXISTS terms_version;
--   DELETE FROM oauth_revocations WHERE provider = 'github';
--   ALTER TABLE oauth_revocations DROP CONSTRAINT IF EXISTS oauth_revocations_provider_check;
--   ALTER TABLE oauth_revocations ADD CONSTRAINT oauth_revocations_provider_check CHECK (provider IN ('google', 'notion'));
--   DROP FUNCTION IF EXISTS connection_consented(uuid, text);
--   DROP TABLE IF EXISTS connection_consents;

CREATE TABLE IF NOT EXISTS connection_consents (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    service text NOT NULL CHECK (service IN ('calendar', 'drive', 'notion')),
    version text NOT NULL,
    language text NOT NULL CHECK (language IN ('ko', 'en')),
    agreed_at timestamptz NOT NULL,
    withdrawn_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS connection_consents_live_key
    ON connection_consents (user_id, service) WHERE withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_connection_consents_user ON connection_consents (user_id);

-- origin is sources.origin or calendar_events.source.
CREATE OR REPLACE FUNCTION connection_consented(owner uuid, origin text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT origin IS NULL OR origin NOT IN ('GOOGLE', 'GOOGLE_DRIVE', 'NOTION') OR EXISTS (
        SELECT 1 FROM connection_consents c
        WHERE c.user_id = owner AND c.withdrawn_at IS NULL
          AND c.service = CASE origin WHEN 'GOOGLE' THEN 'calendar' WHEN 'GOOGLE_DRIVE' THEN 'drive' ELSE 'notion' END)
$$;

ALTER TABLE oauth_revocations DROP CONSTRAINT IF EXISTS oauth_revocations_provider_check;
ALTER TABLE oauth_revocations ADD CONSTRAINT oauth_revocations_provider_check
    CHECK (provider IN ('google', 'notion', 'github'));

ALTER TABLE email_signups ADD COLUMN IF NOT EXISTS terms_version text;
