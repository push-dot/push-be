-- A personal account can hide its 재직 인증 badge without dropping the verification.
-- show_badge only gates the badge (verifiedCompany); 회사 숨기기 still compares the verified domain.
-- Idempotent.
ALTER TABLE personal_company_verifications ADD COLUMN IF NOT EXISTS show_badge boolean NOT NULL DEFAULT true;
