-- Secure input vault, stage 1: per-user data keys, the secrets the user types into a secure card, the
-- login method per recruiting site, and the (stage 2) site cookie store. One user per row, no sharing column.
-- vault_keys.wrapped_key is the user's data key wrapped with the Worker's VAULT_MASTER_KEY; no plaintext key is stored.
-- Revert:
--   DROP TABLE site_sessions, site_logins, vault_secrets, vault_keys;
--   ALTER TABLE approvals DROP CONSTRAINT approvals_kind_chk, ADD CONSTRAINT approvals_kind_chk CHECK (kind IN (
--     'EVIDENCE_USE','DOCUMENT_FINALIZE','APPLICATION_SUBMIT','CLI_EXECUTE','DOCUMENT_EDIT','TOOL_ACTION','RESUME_GATE','EMPLOYER_GATE'));

CREATE TABLE IF NOT EXISTS vault_keys (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    wrapped_key bytea NOT NULL,
    nonce bytea NOT NULL,
    key_version integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- id is the secretRef the AI holds. ciphertext holds the JSON of the fields, never readable without the data key.
CREATE TABLE IF NOT EXISTS vault_secrets (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL,
    label text NOT NULL,
    site_domain text,
    mode text NOT NULL,
    ciphertext bytea NOT NULL,
    nonce bytea NOT NULL,
    key_version integer NOT NULL DEFAULT 1,
    identity boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    expires_at timestamptz,
    CONSTRAINT vault_secrets_kind_chk CHECK (kind IN ('login', 'otp', 'secret')),
    CONSTRAINT vault_secrets_mode_chk CHECK (mode IN ('persistent', 'ephemeral')),
    CONSTRAINT vault_secrets_login_domain_chk CHECK (kind <> 'login' OR site_domain IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_vault_secrets_user ON vault_secrets (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vault_secrets_domain ON vault_secrets (user_id, site_domain);
CREATE INDEX IF NOT EXISTS idx_vault_secrets_expiry ON vault_secrets (expires_at) WHERE expires_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS vault_secrets_login_uidx ON vault_secrets (user_id, site_domain) WHERE kind = 'login';

CREATE TABLE IF NOT EXISTS site_logins (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    domain text NOT NULL,
    name text NOT NULL,
    method text NOT NULL,
    connected_at timestamptz NOT NULL DEFAULT now(),
    last_login_at timestamptz,
    PRIMARY KEY (user_id, domain),
    CONSTRAINT site_logins_method_chk CHECK (method IN ('google', 'password'))
);

-- Stage 2 stores a site's own cookies here. A Google cookie is never stored: the CHECK refuses google.com and
-- every subdomain, and any other google.<tld> host.
CREATE TABLE IF NOT EXISTS site_sessions (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    domain text NOT NULL,
    ciphertext bytea NOT NULL,
    nonce bytea NOT NULL,
    key_version integer NOT NULL DEFAULT 1,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, domain),
    CONSTRAINT site_sessions_not_google_chk CHECK (domain !~* '(^|\.)google\.[a-z.]+\.?$')
);

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_kind_chk;
ALTER TABLE approvals ADD CONSTRAINT approvals_kind_chk CHECK (kind IN (
    'EVIDENCE_USE',
    'DOCUMENT_FINALIZE',
    'APPLICATION_SUBMIT',
    'CLI_EXECUTE',
    'DOCUMENT_EDIT',
    'TOOL_ACTION',
    'RESUME_GATE',
    'EMPLOYER_GATE',
    'SECURE_INPUT',
    'LOGIN_METHOD',
    'SECRET_USE'
));
