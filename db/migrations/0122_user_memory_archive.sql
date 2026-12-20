-- Memories past a user's newest 100 are archived instead of deleted: the prompt skips them, the app still
-- lists them, and editing one restores it. user_memory_events records every change the remember tool makes;
-- a memory's events go with it, so a memory the user deletes leaves no text behind.
-- Revert:
--   DROP TABLE IF EXISTS user_memory_events;
--   DROP INDEX IF EXISTS user_memories_text_trgm;
--   ALTER TABLE user_memories DROP COLUMN IF EXISTS archived_at;

CREATE EXTENSION IF NOT EXISTS pg_trgm;
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS archived_at timestamptz;
CREATE INDEX IF NOT EXISTS user_memories_text_trgm ON user_memories USING gin (text gin_trgm_ops);

CREATE TABLE IF NOT EXISTS user_memory_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    memory_id uuid NOT NULL REFERENCES user_memories(id) ON DELETE CASCADE,
    kind text NOT NULL CONSTRAINT user_memory_events_kind_chk
        CHECK (kind IN ('added', 'updated', 'archived', 'restored')),
    text text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_memory_events_memory_idx ON user_memory_events (memory_id);
CREATE INDEX IF NOT EXISTS user_memory_events_user_idx ON user_memory_events (user_id, created_at DESC);
