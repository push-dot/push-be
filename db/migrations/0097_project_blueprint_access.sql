-- Project blueprints now also come from the resume harness itself (work_mode=experience_blueprint).
-- Those have no application or gap analysis behind them, so both links become nullable.
-- source separates the gap-analysis blueprints (GAP) from the graph ones (GRAPH).
-- chat_thread_id is the conversation that made the blueprint, so it dies with that thread.
-- access_path is the path the user picked at the card: CREDIT (Push credits) or BYOK (own API key),
-- null until picked. It is the app's record only; the server stores no API key (D2).
-- Revert: ALTER TABLE project_blueprints DROP COLUMN source, DROP COLUMN chat_thread_id,
-- DROP COLUMN content, DROP COLUMN access_path; then SET NOT NULL on the two link columns.
-- Shares the 0097 prefix with 0097_drop_bot_schedules.sql on purpose: applied history is keyed by exact filename
-- (services/ai/src/app/db.py run_migrations), so renaming an applied file re-runs it under a new name.

ALTER TABLE project_blueprints
    ALTER COLUMN application_id DROP NOT NULL,
    ALTER COLUMN gap_analysis_id DROP NOT NULL,
    ADD COLUMN source text NOT NULL DEFAULT 'GAP',
    ADD COLUMN chat_thread_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
    ADD COLUMN content jsonb NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN access_path text,
    ADD CONSTRAINT project_blueprints_source_check CHECK (source IN ('GAP', 'GRAPH')),
    ADD CONSTRAINT project_blueprints_access_path_check CHECK (access_path IN ('CREDIT', 'BYOK'));

CREATE INDEX project_blueprints_chat_thread_idx ON project_blueprints (chat_thread_id)
    WHERE chat_thread_id IS NOT NULL;
CREATE INDEX project_blueprints_user_access_idx ON project_blueprints (user_id, access_path)
    WHERE access_path IS NOT NULL;
