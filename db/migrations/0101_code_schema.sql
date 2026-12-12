-- Code sessions are a separate product from the bot. They live in their own
-- schema on the same Neon database so a session can reference public.users
-- (account purge deletes them) without mixing plugin tables into public.
-- plugin_id is free text: a new catalog entry, including a third-party plugin,
-- does not need a migration. config is an object so a later plugin can store
-- settings, account links, or consent without a new column.
-- A row in plugin_installs means the user has it installed. Push App is
-- default-installed in the catalog and materialized on first use. Uninstalling
-- it writes plugin_dismissals so the next materialize does not put the row back.
-- Revert: DROP SCHEMA code CASCADE;

CREATE SCHEMA code;

CREATE TABLE code.code_sessions (
    id uuid PRIMARY KEY,
    owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title text NOT NULL,
    status text NOT NULL,
    repo_full_name text,
    pr_url text,
    conversation_id uuid,
    approval_id uuid,
    idempotency_key text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT code_sessions_status_chk CHECK (status IN ('idle', 'running', 'waiting_input', 'completed', 'failed'))
);

CREATE UNIQUE INDEX code_sessions_idempotency_idx
    ON code.code_sessions (owner_user_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX code_sessions_owner_idx
    ON code.code_sessions (owner_user_id, created_at DESC);

CREATE TABLE code.code_messages (
    id uuid PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES code.code_sessions(id) ON DELETE CASCADE,
    role text NOT NULL,
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT code_messages_role_chk CHECK (role IN ('user', 'assistant', 'system'))
);

CREATE INDEX code_messages_session_idx ON code.code_messages (session_id, created_at);

CREATE TABLE code.code_events (
    session_id uuid NOT NULL REFERENCES code.code_sessions(id) ON DELETE CASCADE,
    seq bigint NOT NULL,
    kind text NOT NULL,
    payload jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (session_id, seq),
    CONSTRAINT code_events_kind_chk CHECK (kind IN ('token', 'status', 'tool', 'diff', 'done', 'error', 'cancelled'))
);

CREATE TABLE code.plugin_installs (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plugin_id text NOT NULL,
    enabled boolean NOT NULL,
    version text NOT NULL,
    config jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, plugin_id),
    CONSTRAINT plugin_installs_config_obj CHECK (jsonb_typeof(config) = 'object')
);

CREATE TABLE code.plugin_dismissals (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plugin_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, plugin_id)
);
