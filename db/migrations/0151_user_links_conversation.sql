-- 4-1: a saved link remembers the conversation it was first saved in, so one conversation's materials
-- can list the links saved there. Backfill: the earliest message of the same user whose text contains
-- the link's url.
-- Revert:
--   DROP INDEX IF EXISTS user_links_conversation_idx;
--   ALTER TABLE user_links DROP COLUMN IF EXISTS conversation_id;

ALTER TABLE user_links ADD COLUMN IF NOT EXISTS conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS user_links_conversation_idx ON user_links (user_id, conversation_id, created_at DESC, id DESC) WHERE conversation_id IS NOT NULL;
-- Backfill: the earliest message of the same user whose text contains the link.
UPDATE user_links l SET conversation_id = f.conversation_id
FROM (SELECT DISTINCT ON (x.id) x.id, m.conversation_id
      FROM user_links x
      JOIN conversations c ON c.user_id = x.user_id
      JOIN messages m ON m.conversation_id = c.id AND strpos(m.text, x.url) > 0
      WHERE x.conversation_id IS NULL
      ORDER BY x.id, m.created_at, m.id) f
WHERE l.id = f.id;