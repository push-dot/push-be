-- 1-3 (C-12): document share links expire after 30 days, same as conversation shares (0071).
-- Revert:
--   ALTER TABLE document_shares DROP COLUMN expires_at;

ALTER TABLE document_shares ADD COLUMN IF NOT EXISTS expires_at timestamptz;

UPDATE document_shares SET expires_at = created_at + interval '30 days' WHERE expires_at IS NULL;

ALTER TABLE document_shares ALTER COLUMN expires_at SET NOT NULL;
-- Rows inserted without an expiry (tests, older code) still get the 30-day default.
ALTER TABLE document_shares ALTER COLUMN expires_at SET DEFAULT (now() + interval '30 days');
