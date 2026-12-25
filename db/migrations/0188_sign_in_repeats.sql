-- A sign-in request repeated after a time-out gets the answer of the first one. The callers have no account yet, so
-- idempotency_keys (user_id NOT NULL) cannot hold these. body_hash is an HMAC of the request body: no code, password,
-- token, mail address or phone number is stored. Rows live 10 minutes. Older releases do not read this table.
-- Revert: DROP TABLE sign_in_repeats;
CREATE TABLE IF NOT EXISTS sign_in_repeats (
    path text NOT NULL,
    key uuid NOT NULL,
    body_hash text NOT NULL,
    state text NOT NULL CHECK (state IN ('RUNNING', 'DONE')),
    user_id uuid REFERENCES users(id) ON DELETE CASCADE,
    signup_id uuid REFERENCES email_signups(id) ON DELETE CASCADE,
    created boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (path, key)
);
CREATE INDEX IF NOT EXISTS sign_in_repeats_created_idx ON sign_in_repeats (created_at);
