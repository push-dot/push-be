-- 4-6a: the bot schedules a follow-up check the user approved (source 'proposed'), the user can
-- cancel it, and the hourly cron runs each one once.
--
-- Revert:
--   DROP INDEX IF EXISTS bot_wakeups_proposed_due_idx;
--   DROP INDEX IF EXISTS bot_wakeups_proposed_user_idx;
--   ALTER TABLE bot_wakeups DROP CONSTRAINT IF EXISTS IF EXISTS bot_wakeups_source_chk,
--     ADD CONSTRAINT bot_wakeups_source_chk CHECK (source IN ('routine', 'event'));
--   ALTER TABLE bot_wakeups DROP CONSTRAINT IF EXISTS IF EXISTS bot_wakeups_status_chk,
--     ADD CONSTRAINT bot_wakeups_status_chk CHECK (status IN ('QUEUED', 'RUNNING', 'DONE', 'SKIPPED', 'FAILED'));

ALTER TABLE bot_wakeups DROP CONSTRAINT IF EXISTS bot_wakeups_source_chk;
ALTER TABLE bot_wakeups ADD CONSTRAINT bot_wakeups_source_chk CHECK (source IN ('routine', 'event', 'proposed'));
ALTER TABLE bot_wakeups DROP CONSTRAINT IF EXISTS bot_wakeups_status_chk;
ALTER TABLE bot_wakeups ADD CONSTRAINT bot_wakeups_status_chk CHECK (status IN ('QUEUED', 'RUNNING', 'DONE', 'SKIPPED', 'FAILED', 'CANCELED'));
CREATE INDEX IF NOT EXISTS bot_wakeups_proposed_due_idx ON bot_wakeups (scheduled_for) WHERE source = 'proposed' AND status = 'QUEUED';
CREATE INDEX IF NOT EXISTS bot_wakeups_proposed_user_idx ON bot_wakeups (user_id, created_at) WHERE source = 'proposed';