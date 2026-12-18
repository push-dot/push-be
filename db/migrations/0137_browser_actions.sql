-- I-10/J-31: append-only browser action log and one-time live-view tokens.
--
-- browser_actions records every external site manipulation. Input values are never stored:
-- only field labels, a form hash, the origin/path, and the outcome. The table cannot be
-- updated, deleted or truncated by the app role, and there is no setting that turns it off.
-- browser_view_tokens backs the 60 second, one-time live-view URL (J-31).
-- Revert:
--   DROP FUNCTION IF EXISTS consume_browser_view_token(uuid, timestamptz);
--   DROP TABLE IF EXISTS browser_view_tokens;
--   DROP TABLE IF EXISTS browser_actions;
--   DROP FUNCTION IF EXISTS browser_actions_append_only();

CREATE TABLE IF NOT EXISTS browser_actions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at timestamptz NOT NULL DEFAULT now(),
    user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
    job_id text,
    action text NOT NULL,
    origin text NOT NULL,
    path text NOT NULL DEFAULT '',
    element_label text,
    outcome text NOT NULL,
    refusal_reason text,
    approval_id uuid,
    snapshot_id text,
    form_hash text,
    field_labels text[] NOT NULL DEFAULT '{}',
    CONSTRAINT browser_actions_action_chk CHECK (
        length(action) <= 40 AND action ~ '^[a-z][a-z0-9_]*$'),
    CONSTRAINT browser_actions_origin_chk CHECK (
        length(origin) <= 300 AND origin ~ '^https://'),
    CONSTRAINT browser_actions_path_chk CHECK (length(path) <= 300),
    CONSTRAINT browser_actions_label_chk CHECK (
        element_label IS NULL OR length(element_label) <= 80),
    CONSTRAINT browser_actions_outcome_chk CHECK (
        length(outcome) <= 40 AND outcome ~ '^[a-z][a-z0-9_]*$'),
    CONSTRAINT browser_actions_refusal_chk CHECK (
        refusal_reason IS NULL OR (
            length(refusal_reason) <= 80 AND refusal_reason ~ '^[A-Z][A-Z0-9_]*$')),
    CONSTRAINT browser_actions_snapshot_chk CHECK (
        snapshot_id IS NULL OR length(snapshot_id) <= 80),
    CONSTRAINT browser_actions_form_hash_chk CHECK (
        form_hash IS NULL OR form_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT browser_actions_field_labels_chk CHECK (
        array_length(field_labels, 1) IS NULL OR (
            array_length(field_labels, 1) <= 40
            AND array_to_string(field_labels, E'\n') !~ '[\r\n]'))
);

CREATE INDEX IF NOT EXISTS browser_actions_user_idx
    ON browser_actions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS browser_actions_action_idx
    ON browser_actions (action, created_at DESC);

CREATE OR REPLACE FUNCTION browser_actions_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- TRUNCATE is never a referential action. A direct DELETE/UPDATE is blocked by the revoked
    -- grants and by this trigger. A parent delete (user/conversation) cascades at depth > 1:
    -- allow it so account and thread deletion still work, and keep the anonymized row.
    IF TG_OP <> 'TRUNCATE' AND pg_trigger_depth() > 1 THEN
        RETURN COALESCE(NEW, OLD);
    END IF;
    RAISE EXCEPTION 'browser_actions is append-only' USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER IF EXISTS browser_actions_append_only_row ON browser_actions;
CREATE TRIGGER browser_actions_append_only_row
    BEFORE UPDATE OR DELETE ON browser_actions FOR EACH ROW
    EXECUTE FUNCTION browser_actions_append_only();

DROP TRIGGER IF EXISTS browser_actions_append_only_truncate ON browser_actions;
CREATE TRIGGER browser_actions_append_only_truncate
    BEFORE TRUNCATE ON browser_actions FOR EACH STATEMENT
    EXECUTE FUNCTION browser_actions_append_only();

REVOKE UPDATE, DELETE, TRUNCATE ON browser_actions FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON browser_actions FROM CURRENT_USER;

-- J-31: the token id is the one-time jti. Consuming is one atomic UPDATE, so a replay
-- (or a second tab) cannot open the same viewer twice.
CREATE TABLE IF NOT EXISTS browser_view_tokens (
    jti uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    used_at timestamptz
);

CREATE INDEX IF NOT EXISTS browser_view_tokens_expiry_idx
    ON browser_view_tokens (expires_at);

CREATE OR REPLACE FUNCTION consume_browser_view_token(p_jti uuid, p_now timestamptz)
RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
    consumed uuid;
BEGIN
    IF p_jti IS NULL OR p_now IS NULL THEN
        RETURN NULL;
    END IF;
    UPDATE browser_view_tokens
    SET used_at = p_now
    WHERE jti = p_jti AND used_at IS NULL AND expires_at > p_now
    RETURNING user_id INTO consumed;
    RETURN consumed;
END;
$$;