-- A personal account proves the company it works at with a code sent to a company-domain mailbox.
-- The company is not stored: the verified domain is linked at read time to a business-verified company
-- whose employer members log in with that domain, so a company that joins later links without a backfill.
ALTER TABLE contact_email_codes ADD COLUMN purpose text NOT NULL DEFAULT 'CONTACT';
ALTER TABLE contact_email_codes ADD CONSTRAINT contact_email_codes_purpose_chk CHECK (purpose IN ('CONTACT', 'COMPANY'));
DROP INDEX contact_email_codes_user_sent_idx;
CREATE INDEX contact_email_codes_user_purpose_sent_idx ON contact_email_codes (user_id, purpose, sent_at DESC);

CREATE TABLE personal_company_verifications (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    email text NOT NULL UNIQUE,
    email_domain text NOT NULL,
    verified_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT personal_company_verifications_email_lower_chk CHECK (email = lower(email)),
    CONSTRAINT personal_company_verifications_domain_chk CHECK (email_domain = split_part(email, '@', 2))
);

CREATE INDEX personal_company_verifications_domain_idx ON personal_company_verifications (email_domain);
