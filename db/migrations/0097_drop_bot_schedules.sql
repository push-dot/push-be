-- "예약한 일" (bot schedules) is removed. The app no longer saves a prompt that a bot runs on its own,
-- and core-api no longer has the routes or the hourly runner that sent the due rows.
-- Revert: db/migrations/0078_bot_schedules.sql.
-- Shares the 0097 prefix with 0097_project_blueprint_access.sql on purpose: applied history is keyed by exact
-- filename (services/ai/src/app/db.py run_migrations), so renaming an applied file re-runs it under a new name.
DROP TABLE IF EXISTS bot_schedules;
