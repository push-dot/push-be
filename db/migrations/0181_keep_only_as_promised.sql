-- Retention: what the hourly purge (services/ai account_purge.py) needs to delete on time and to keep long enough.
-- 1. A report of an AI answer is kept 3 years, also when the chat or the Bot it is about is deleted.
-- 2. The watch keys of notification_dedupes no longer come back for a user that no longer exists (see 0081).
--
-- Revert: DELETE FROM message_reports WHERE bot_id IS NULL OR message_id IS NULL; ALTER both columns SET NOT NULL and
--   make their keys ON DELETE CASCADE again; run the CREATE FUNCTION of 0081 as CREATE OR REPLACE.

ALTER TABLE message_reports
    ALTER COLUMN bot_id DROP NOT NULL,
    ALTER COLUMN message_id DROP NOT NULL,
    DROP CONSTRAINT IF EXISTS message_reports_bot_id_fkey,
    DROP CONSTRAINT IF EXISTS message_reports_message_id_fkey,
    ADD CONSTRAINT message_reports_bot_id_fkey FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE SET NULL,
    ADD CONSTRAINT message_reports_message_id_fkey FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION notification_dedupes_watch_reset() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO notification_dedupes (dedupe_key, created_at)
    SELECT dedupe_key, now() FROM gone
    WHERE (dedupe_key LIKE 'watch:new:%'
       OR (dedupe_key LIKE 'watch:closed:%' AND created_at > now() - interval '3 days'))
      AND EXISTS (SELECT 1 FROM users u WHERE u.id::text = split_part(gone.dedupe_key, ':', 3))
    ON CONFLICT (dedupe_key) DO NOTHING;
    RETURN NULL;
END
$$;
