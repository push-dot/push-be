-- Explicit permission to send a user's data to third-party AI providers (App Store 5.1.2(i)).
-- Stores the disclosure version the user agreed to and when. Withdrawing clears both.
-- Revert: ALTER TABLE user_consents DROP COLUMN ai_transfer_version, DROP COLUMN ai_transfer_at;
ALTER TABLE user_consents
    ADD COLUMN ai_transfer_version text,
    ADD COLUMN ai_transfer_at timestamptz,
    ADD CONSTRAINT user_consents_ai_transfer_chk CHECK ((ai_transfer_version IS NULL) = (ai_transfer_at IS NULL));
