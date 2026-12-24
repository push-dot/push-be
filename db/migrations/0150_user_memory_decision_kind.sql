-- 3-3: decisions become a memory kind. Rules, preferences and decisions change only on the user's
-- own explicit request; the harness enforces that, and the DB check only learns the new kind.
-- Revert:
--   ALTER TABLE user_memories DROP CONSTRAINT IF EXISTS user_memories_kind_chk;
--   ALTER TABLE user_memories ADD CONSTRAINT user_memories_kind_chk
--       CHECK (kind IN ('fact', 'preference', 'rule'));

ALTER TABLE user_memories DROP CONSTRAINT IF EXISTS user_memories_kind_chk;
ALTER TABLE user_memories ADD CONSTRAINT user_memories_kind_chk
    CHECK (kind IN ('fact', 'preference', 'rule', 'decision'));
