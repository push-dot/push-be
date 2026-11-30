-- A social login's profile photo travels with its exchange code so the account can take it on sign-in.
-- Idempotent.
ALTER TABLE exchange_codes ADD COLUMN IF NOT EXISTS picture_url text;
