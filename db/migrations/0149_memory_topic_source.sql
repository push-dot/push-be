-- 3-1: memory topics keep their source conversation/tool and a particle-normalized title key, so
-- titles that differ only by Korean particles update one row. Old rows keep NULL norm_key and still
-- match by slug.
-- Revert:
--   ALTER TABLE user_memory_topics
--       DROP COLUMN IF EXISTS source_conversation_id,
--       DROP COLUMN IF EXISTS source_tool,
--       DROP COLUMN IF EXISTS norm_key;

ALTER TABLE user_memory_topics
    ADD COLUMN IF NOT EXISTS source_conversation_id uuid,
    ADD COLUMN IF NOT EXISTS source_tool text,
    ADD COLUMN IF NOT EXISTS norm_key text;