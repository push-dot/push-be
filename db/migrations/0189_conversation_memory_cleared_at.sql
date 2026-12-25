-- When the user last deleted their conversation memories. The AI's later save of a missed turn takes only
-- turns that finished after it, so a deleted memory does not come back. Additive: older code ignores it.
-- Revert: ALTER TABLE user_consents DROP COLUMN conversation_memory_cleared_at;
ALTER TABLE user_consents ADD COLUMN IF NOT EXISTS conversation_memory_cleared_at timestamptz;
