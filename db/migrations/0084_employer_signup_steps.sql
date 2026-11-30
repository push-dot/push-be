-- Employer email signup is a wizard: mail code, business check, representative phone code, then the password.
-- 1. The mail code is a contact_email_codes row with purpose SIGNUP: no account exists yet, so it has no
--    user_id and belongs to the address, and its id is the email_signups row that mailed it.
-- 2. Each step the server checked is kept on the pending email_signups row, so the client cannot skip one.
--    The password step creates the user, the verified company and its ADMIN membership from this row.
-- A row with email_verified_at NULL is a signup mailed a link before this change; it verifies the old way.
-- Idempotent.
ALTER TABLE contact_email_codes ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE contact_email_codes DROP CONSTRAINT IF EXISTS contact_email_codes_purpose_chk;
ALTER TABLE contact_email_codes ADD CONSTRAINT contact_email_codes_purpose_chk CHECK (purpose IN ('CONTACT', 'COMPANY', 'SIGNUP'));
ALTER TABLE contact_email_codes DROP CONSTRAINT IF EXISTS contact_email_codes_owner_chk;
ALTER TABLE contact_email_codes ADD CONSTRAINT contact_email_codes_owner_chk CHECK ((user_id IS NULL) = (purpose = 'SIGNUP'));
CREATE INDEX IF NOT EXISTS contact_email_codes_signup_email_sent_idx ON contact_email_codes (email, sent_at DESC) WHERE user_id IS NULL;

ALTER TABLE email_signups ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
ALTER TABLE email_signups ADD COLUMN IF NOT EXISTS b_no text;
ALTER TABLE email_signups ADD COLUMN IF NOT EXISTS company_name text;
ALTER TABLE email_signups ADD COLUMN IF NOT EXISTS legal_name text;
ALTER TABLE email_signups ADD COLUMN IF NOT EXISTS representative_name text;
ALTER TABLE email_signups ADD COLUMN IF NOT EXISTS business_verified_at timestamptz;
ALTER TABLE email_signups ADD COLUMN IF NOT EXISTS phone text;
ALTER TABLE email_signups ADD COLUMN IF NOT EXISTS phone_verified_at timestamptz;
