-- A notice keeps why Expo refused a push: {"DeviceNotRegistered": 2, ...}, error codes and counts only.
-- Revert:
--   ALTER TABLE notice_broadcasts DROP COLUMN IF EXISTS push_refused;

ALTER TABLE notice_broadcasts
  ADD COLUMN IF NOT EXISTS push_refused jsonb NOT NULL DEFAULT '{}';
