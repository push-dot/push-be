-- user_consents holds only the latest state of an agreement, so turning one off lost its version and time.
-- Every agreement and every withdrawal is kept here, whoever writes user_consents. Access checks still read
-- user_consents. Rows follow the user. Terms, marketing and connections have their own records.
-- Revert:
--   DROP TRIGGER IF EXISTS user_consents_events ON user_consents;
--   DROP FUNCTION IF EXISTS record_agreement_events();
--   DROP TABLE IF EXISTS user_agreement_events;

-- 0167 adds these too; a database that does not have it yet needs them for the function below.
ALTER TABLE user_consents
    ADD COLUMN IF NOT EXISTS reference_version text,
    ADD COLUMN IF NOT EXISTS reference_at timestamptz;

CREATE TABLE IF NOT EXISTS user_agreement_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('AI_TRANSFER', 'CONVERSATION_MEMORY', 'REFERENCE_DATA')),
    -- The text that was agreed to; a withdrawal names the text it ends.
    version text,
    agreed boolean NOT NULL,
    at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_agreement_events_user ON user_agreement_events (user_id, kind, at DESC);

CREATE OR REPLACE FUNCTION record_agreement_events() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO user_agreement_events (user_id, kind, version, agreed, at)
    SELECT NEW.user_id, s.kind,
           CASE WHEN s.is_on THEN s.version ELSE s.old_version END,
           s.is_on,
           CASE WHEN s.is_on THEN COALESCE(s.at, now()) ELSE COALESCE(s.off_at, now()) END
    FROM (VALUES
        ('AI_TRANSFER', NEW.ai_transfer_at IS NOT NULL, NEW.ai_transfer_version, NEW.ai_transfer_at, NULL::timestamptz,
            OLD.ai_transfer_at IS NOT NULL, OLD.ai_transfer_version, OLD.ai_transfer_at),
        ('CONVERSATION_MEMORY', COALESCE(NEW.conversation_memory, false), NEW.conversation_memory_version,
            NEW.conversation_memory_at, NEW.conversation_memory_at,
            COALESCE(OLD.conversation_memory, false), OLD.conversation_memory_version, OLD.conversation_memory_at),
        ('REFERENCE_DATA', COALESCE(NEW.reference_data, false), NEW.reference_version,
            COALESCE(NEW.reference_at, NEW.updated_at), NEW.updated_at,
            COALESCE(OLD.reference_data, false), OLD.reference_version, COALESCE(OLD.reference_at, OLD.updated_at))
    ) AS s (kind, is_on, version, at, off_at, was_on, old_version, old_at)
    WHERE s.is_on IS DISTINCT FROM s.was_on
       OR (s.is_on AND (s.version, s.at) IS DISTINCT FROM (s.old_version, s.old_at));
    RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS user_consents_events ON user_consents;
CREATE TRIGGER user_consents_events AFTER INSERT OR UPDATE ON user_consents
    FOR EACH ROW EXECUTE FUNCTION record_agreement_events();

-- The agreements that are on today are the first records.
INSERT INTO user_agreement_events (user_id, kind, version, agreed, at)
SELECT c.user_id, s.kind, s.version, true, s.at
FROM user_consents c CROSS JOIN LATERAL (VALUES
    ('AI_TRANSFER', c.ai_transfer_at IS NOT NULL, c.ai_transfer_version, c.ai_transfer_at),
    ('CONVERSATION_MEMORY', COALESCE(c.conversation_memory, false), c.conversation_memory_version, COALESCE(c.conversation_memory_at, now())),
    ('REFERENCE_DATA', COALESCE(c.reference_data, false), c.reference_version, COALESCE(c.reference_at, c.updated_at, now()))
) AS s (kind, is_on, version, at)
WHERE s.is_on AND NOT EXISTS (SELECT 1 FROM user_agreement_events e WHERE e.user_id = c.user_id AND e.kind = s.kind);
