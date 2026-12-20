-- be-2: a saved memory records the user message it came from. The message (or its conversation)
-- can be deleted later; the memory stays and the source becomes NULL.
-- Revert:
--   ALTER TABLE user_memories DROP COLUMN IF EXISTS source_message_id;

ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS source_message_id uuid REFERENCES messages(id) ON DELETE SET NULL;