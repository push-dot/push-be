-- The refresh token of a web sign-in with Apple, kept sealed to end the permission when the account is purged.
-- oauth_revocations keeps the row of a purged account until Apple has answered, so it no longer follows users.
-- Revert:
--   DROP TRIGGER users_end_waiting_revocations ON users; DROP FUNCTION end_waiting_revocations();
--   DELETE FROM oauth_revocations WHERE user_id NOT IN (SELECT id FROM users);
--   ALTER TABLE oauth_revocations ADD CONSTRAINT oauth_revocations_user_id_fkey
--     FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
--   ALTER TABLE exchange_codes DROP COLUMN apple_token_ciphertext, DROP COLUMN apple_token_nonce;
--   DROP TABLE apple_sign_in_tokens;

CREATE TABLE IF NOT EXISTS apple_sign_in_tokens (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    token_ciphertext bytea NOT NULL,
    token_nonce bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- On the way from Apple's callback to the exchange, where the account is not known yet.
ALTER TABLE exchange_codes
    ADD COLUMN IF NOT EXISTS apple_token_ciphertext bytea,
    ADD COLUMN IF NOT EXISTS apple_token_nonce bytea;

ALTER TABLE oauth_revocations DROP CONSTRAINT IF EXISTS oauth_revocations_user_id_fkey;

-- Without the foreign key a purge would leave the other providers' waiting grants behind: only Apple's outlives it.
CREATE OR REPLACE FUNCTION end_waiting_revocations() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM oauth_revocations WHERE user_id = OLD.id AND provider <> 'apple';
    RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS users_end_waiting_revocations ON users;
CREATE TRIGGER users_end_waiting_revocations AFTER DELETE ON users
FOR EACH ROW EXECUTE FUNCTION end_waiting_revocations();
