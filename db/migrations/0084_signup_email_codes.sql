-- Employer email signup proves the mailbox with a 6-digit code instead of a link. The code is a
-- contact_email_codes row with purpose SIGNUP: no account exists yet, so it has no user_id and belongs
-- to the address, and its id is the email_signups row that mailed it. Idempotent.
ALTER TABLE contact_email_codes ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE contact_email_codes DROP CONSTRAINT IF EXISTS contact_email_codes_purpose_chk;
ALTER TABLE contact_email_codes ADD CONSTRAINT contact_email_codes_purpose_chk CHECK (purpose IN ('CONTACT', 'COMPANY', 'SIGNUP'));
ALTER TABLE contact_email_codes DROP CONSTRAINT IF EXISTS contact_email_codes_owner_chk;
ALTER TABLE contact_email_codes ADD CONSTRAINT contact_email_codes_owner_chk CHECK ((user_id IS NULL) = (purpose = 'SIGNUP'));
CREATE INDEX IF NOT EXISTS contact_email_codes_signup_email_sent_idx ON contact_email_codes (email, sent_at DESC) WHERE user_id IS NULL;
