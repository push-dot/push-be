-- 5-1: inbound mail hardening: an unknown alias is refused, a mail without Message-ID still
-- dedupes on a content hash, and the sender is trusted only when Cloudflare reports DKIM and
-- DMARC pass.
--
-- Revert:
--   ALTER TABLE inbound_emails DROP COLUMN IF EXISTS sender_verified;

ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS sender_verified boolean NOT NULL DEFAULT false;