-- An operator notice (terms or privacy policy change) sent once to every account. Idempotent.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_chk;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_chk CHECK (type IN ('DEADLINE', 'OFFER', 'COMMENT', 'AI_DONE', 'APPLICATION_STAGE', 'NOTICE'));

-- One row per broadcast. The key is the operator's name for it; a second send with the same key does nothing.
-- effective_on is the send day (Asia/Seoul) + 30. user_ids NULL means every account; a test send lists its accounts.
CREATE TABLE IF NOT EXISTS notice_broadcasts (
    key text PRIMARY KEY,
    title text NOT NULL,
    body text NOT NULL,
    target jsonb NOT NULL DEFAULT '{}',
    effective_on date NOT NULL,
    user_ids uuid[],
    recipients integer NOT NULL DEFAULT 0,
    pushed integer NOT NULL DEFAULT 0,
    emailed integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    CONSTRAINT notice_broadcasts_key_chk CHECK (key ~ '^[a-z0-9][a-z0-9.-]{0,63}$')
);
