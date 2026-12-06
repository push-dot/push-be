-- "예약한 일" (bot schedules) is removed. The app no longer saves a prompt that a bot runs on its own,
-- and core-api no longer has the routes or the hourly runner that sent the due rows.
-- Revert: db/migrations/0078_bot_schedules.sql.
DROP TABLE IF EXISTS bot_schedules;
