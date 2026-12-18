-- Track 2-1 (D-02, M-21, O-28, O-35, M-36, N-242, O-37): a memory belongs to one Bot or to
-- everyone (bot_id IS NULL). Automatic prompt injection reads public + the current Bot only;
-- another Bot reads across scopes only through the explicit recall_memories tool, which audits.
-- Revert:
--   DROP TABLE IF EXISTS user_memory_tombstones;
--   DROP INDEX IF EXISTS user_memories_scope_idx;
--   DROP INDEX IF EXISTS user_memories_user_bot_text_key;
--   CREATE UNIQUE INDEX IF NOT EXISTS user_memories_user_text_key ON user_memories (user_id, text);
--   ALTER TABLE user_memories DROP COLUMN IF EXISTS model;
--   ALTER TABLE user_memories DROP COLUMN IF EXISTS source_exposure;
--   ALTER TABLE user_memories DROP COLUMN IF EXISTS source_conversation_id;
--   ALTER TABLE user_memories DROP COLUMN IF EXISTS source_job_id;
--   ALTER TABLE user_memories DROP COLUMN IF EXISTS origin;
--   ALTER TABLE user_memories DROP COLUMN IF EXISTS pinned;
--   ALTER TABLE user_memories DROP COLUMN IF EXISTS kind;
--   ALTER TABLE user_memories DROP COLUMN IF EXISTS bot_id;

ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS bot_id uuid REFERENCES bots(id) ON DELETE CASCADE;
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'fact';
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'user';
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS source_job_id uuid;
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS source_conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL;
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS source_exposure text;
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS model text;

ALTER TABLE user_memories DROP CONSTRAINT IF EXISTS user_memories_kind_chk;
ALTER TABLE user_memories ADD CONSTRAINT user_memories_kind_chk
    CHECK (kind IN ('fact', 'preference', 'rule'));
ALTER TABLE user_memories DROP CONSTRAINT IF EXISTS user_memories_origin_chk;
ALTER TABLE user_memories ADD CONSTRAINT user_memories_origin_chk
    CHECK (origin IN ('user', 'bot', 'tidy'));
ALTER TABLE user_memories DROP CONSTRAINT IF EXISTS user_memories_source_exposure_chk;
ALTER TABLE user_memories ADD CONSTRAINT user_memories_source_exposure_chk
    CHECK (source_exposure IS NULL OR source_exposure IN ('NONE', 'THREAD', 'RUN'));
ALTER TABLE user_memories DROP CONSTRAINT IF EXISTS user_memories_model_chk;
ALTER TABLE user_memories ADD CONSTRAINT user_memories_model_chk
    CHECK (model IS NULL OR char_length(model) <= 200);

-- The same sentence may exist once per Bot scope, and once as a public memory. The old
-- (user_id, text) unique index would let one Bot rewrite another Bot's memory.
DROP INDEX IF EXISTS user_memories_user_text_key;
CREATE UNIQUE INDEX IF NOT EXISTS user_memories_user_bot_text_key
    ON user_memories (user_id, COALESCE(bot_id, '00000000-0000-0000-0000-000000000000'::uuid), text);
CREATE INDEX IF NOT EXISTS user_memories_scope_idx
    ON user_memories (user_id, bot_id, updated_at DESC) WHERE archived_at IS NULL;

-- A deleted fact stays as a tombstone so the same fact (or a particle/spacing variant) is not
-- re-added by a later turn. Text is kept for the similarity check; no secret patterns are allowed
-- there either (the remember path already refuses resident registration numbers).
CREATE TABLE IF NOT EXISTS user_memory_tombstones (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id uuid REFERENCES bots(id) ON DELETE CASCADE,
    norm_key text NOT NULL,
    text text NOT NULL CONSTRAINT user_memory_tombstones_text_chk CHECK (char_length(text) BETWEEN 1 AND 300),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_memory_tombstones_scope_idx
    ON user_memory_tombstones (
        user_id, COALESCE(bot_id, '00000000-0000-0000-0000-000000000000'::uuid), norm_key);
CREATE INDEX IF NOT EXISTS user_memory_tombstones_text_trgm
    ON user_memory_tombstones USING gin (text gin_trgm_ops);