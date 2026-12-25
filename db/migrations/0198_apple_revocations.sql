-- oauth_revocations takes the Apple grant of a deleted account that could not be revoked at once.
-- Revert:
--   DELETE FROM oauth_revocations WHERE provider = 'apple';
--   ALTER TABLE oauth_revocations DROP CONSTRAINT oauth_revocations_provider_check, ADD CONSTRAINT oauth_revocations_provider_check CHECK (provider IN (
--     'google','notion','github')) NOT VALID;
--   ALTER TABLE oauth_revocations VALIDATE CONSTRAINT oauth_revocations_provider_check;

ALTER TABLE oauth_revocations DROP CONSTRAINT IF EXISTS oauth_revocations_provider_check, ADD CONSTRAINT oauth_revocations_provider_check CHECK (provider IN (
    'google',
    'notion',
    'github',
    'apple'
)) NOT VALID;
ALTER TABLE oauth_revocations VALIDATE CONSTRAINT oauth_revocations_provider_check;
