-- Push Code with the user's own API key (services/core-api/src/code-keys.ts).
-- code_api_keys: one key per company, sealed with the user's data key (vault_keys). Only company, last4 and saved_at leave the server.
-- code_run_credits.own_key: the company whose key pays the model; NULL is our key. model_calls: calls the proxy sent for such a run.
-- code.code_sessions.key_source: who pays the model in this session's runs. A message can change it, like the model.
-- Revert: ALTER TABLE code.code_sessions DROP COLUMN key_source; ALTER TABLE code_run_credits DROP COLUMN own_key, DROP COLUMN model_calls;
--         DROP TABLE code_api_keys; DELETE FROM connection_consents WHERE service IN ('anthropic', 'openai');
--         ALTER TABLE connection_consents DROP CONSTRAINT connection_consents_service_check;
--         ALTER TABLE connection_consents ADD CONSTRAINT connection_consents_service_check CHECK (service IN ('calendar', 'drive', 'notion'));
CREATE TABLE IF NOT EXISTS code_api_keys (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    company text NOT NULL CHECK (company IN ('ANTHROPIC', 'OPENAI')),
    ciphertext bytea NOT NULL,
    nonce bytea NOT NULL,
    last4 text NOT NULL,
    status text NOT NULL DEFAULT 'OK' CHECK (status IN ('OK', 'REFUSED')),
    saved_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, company)
);
ALTER TABLE connection_consents DROP CONSTRAINT IF EXISTS connection_consents_service_check;
ALTER TABLE connection_consents ADD CONSTRAINT connection_consents_service_check
    CHECK (service IN ('calendar', 'drive', 'notion', 'anthropic', 'openai'));
ALTER TABLE code_run_credits
    ADD COLUMN IF NOT EXISTS own_key text CHECK (own_key IN ('ANTHROPIC', 'OPENAI')),
    ADD COLUMN IF NOT EXISTS model_calls integer NOT NULL DEFAULT 0;
ALTER TABLE code.code_sessions
    ADD COLUMN IF NOT EXISTS key_source text NOT NULL DEFAULT 'CREDITS' CHECK (key_source IN ('CREDITS', 'OWN_KEY'));
