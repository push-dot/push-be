-- Two iOS apps (push, push-bot) share one account. user_devices.app routes a push to the right app; notifications.source marks Bot-originated notifications. Idempotent.
ALTER TABLE user_devices ADD COLUMN IF NOT EXISTS app text NOT NULL DEFAULT 'push';
ALTER TABLE user_devices DROP CONSTRAINT IF EXISTS user_devices_app_chk;
ALTER TABLE user_devices ADD CONSTRAINT user_devices_app_chk CHECK (app IN ('push', 'push-bot'));

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'push';
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_source_chk;
ALTER TABLE notifications ADD CONSTRAINT notifications_source_chk CHECK (source IN ('bot', 'push'));
-- Every AI_DONE notice comes from a Bot (deadline/new-posting watch or a finished reply).
UPDATE notifications SET source = 'bot' WHERE type = 'AI_DONE' AND source <> 'bot';
CREATE INDEX IF NOT EXISTS idx_notifications_source_list ON notifications (user_id, source, created_at DESC, id DESC);
