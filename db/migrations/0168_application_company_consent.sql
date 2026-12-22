-- An application keeps the consent to give its data to the company: the wording's version and the
-- server time. Older applications stay NULL.
-- Revert:
--   ALTER TABLE applications DROP COLUMN IF EXISTS company_consent_version, DROP COLUMN IF EXISTS company_consented_at;

ALTER TABLE applications
  ADD COLUMN IF NOT EXISTS company_consent_version text,
  ADD COLUMN IF NOT EXISTS company_consented_at timestamptz;
