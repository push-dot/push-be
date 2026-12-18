-- Track 2-5 (D-04, D-11, E-17): Drive/Notion imports are RAG sources, never user_memories,
-- and check/suggestion feedback is a row that hides an item for 30 days.
-- Revert:
--   DROP TABLE IF EXISTS check_feedback;
--   DROP INDEX IF EXISTS sources_external_key;
--   ALTER TABLE sources DROP COLUMN IF EXISTS external_url;
--   ALTER TABLE sources DROP COLUMN IF EXISTS external_id;
--   ALTER TABLE sources DROP CONSTRAINT IF EXISTS sources_origin_chk;
--   ALTER TABLE sources ADD CONSTRAINT sources_origin_chk CHECK (origin IN ('UPLOAD', 'AI'));

ALTER TABLE sources DROP CONSTRAINT IF EXISTS sources_origin_chk;
ALTER TABLE sources ADD CONSTRAINT sources_origin_chk
    CHECK (origin IN ('UPLOAD', 'AI', 'GOOGLE_DRIVE', 'NOTION'));
ALTER TABLE sources ADD COLUMN IF NOT EXISTS external_id text;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS external_url text;
CREATE UNIQUE INDEX IF NOT EXISTS sources_external_key
    ON sources (user_id, origin, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS check_feedback (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_key text NOT NULL CONSTRAINT check_feedback_item_key_chk
        CHECK (char_length(item_key) BETWEEN 1 AND 200),
    action text NOT NULL CONSTRAINT check_feedback_action_chk
        CHECK (action IN ('hide', 'not_useful')),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, item_key, action)
);
CREATE INDEX IF NOT EXISTS check_feedback_active_idx
    ON check_feedback (user_id, item_key, expires_at);