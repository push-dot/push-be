-- People edit their own posts and comments; the column says when the last edit changed something.
-- Revert:
--   ALTER TABLE posts DROP COLUMN edited_at;
--   ALTER TABLE post_comments DROP COLUMN edited_at;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS edited_at timestamptz;
ALTER TABLE post_comments ADD COLUMN IF NOT EXISTS edited_at timestamptz;
