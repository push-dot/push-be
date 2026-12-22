-- The name of the connected Google calendar (normally the account address), from the event sync.
-- An approval card says it, so the user sees which account an event goes to. It is personal data:
-- never logged, and gone with the connection row on disconnect.
-- 0163 is the Google Drive connection, built on another branch at the same time.
-- Revert:
--   ALTER TABLE google_integrations DROP COLUMN IF EXISTS calendar_name;

ALTER TABLE google_integrations
    ADD COLUMN IF NOT EXISTS calendar_name text;
