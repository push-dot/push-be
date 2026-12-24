-- 6-7: an operator notice can be scheduled, edited with a revision check, and withdrawn.
-- A withdrawn notice stays in notice_broadcasts and its NOTICE rows stay; only the app banner hides it.
--
-- Revert:
--   DROP INDEX IF EXISTS notice_broadcasts_due_idx;
--   ALTER TABLE notice_broadcasts DROP COLUMN IF EXISTS payload;
--   ALTER TABLE notice_broadcasts DROP COLUMN IF EXISTS revision;
--   ALTER TABLE notice_broadcasts DROP COLUMN IF EXISTS withdrawn_at;
--   ALTER TABLE notice_broadcasts DROP COLUMN IF EXISTS publish_at;

ALTER TABLE notice_broadcasts ADD COLUMN IF NOT EXISTS publish_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE notice_broadcasts ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz;
ALTER TABLE notice_broadcasts ADD COLUMN IF NOT EXISTS revision int NOT NULL DEFAULT 1;
-- The parsed notice (title, body, url, mail, kind, userIds, publishAt) so a scheduled row can be sent later.
ALTER TABLE notice_broadcasts ADD COLUMN IF NOT EXISTS payload jsonb;

CREATE INDEX IF NOT EXISTS notice_broadcasts_due_idx
    ON notice_broadcasts (publish_at) WHERE finished_at IS NULL AND withdrawn_at IS NULL;