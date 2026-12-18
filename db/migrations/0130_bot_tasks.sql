-- Track 4-2 (O-78, O-80, O-85, O-91, O-92): a per-user/Bot task store with
-- optimistic revisions and append-only history. Closing a task is refused while
-- its approval, job or future calendar event is still open.
-- Revert:
--   DROP TRIGGER IF EXISTS bot_task_events_immutable ON bot_task_events;
--   DROP FUNCTION IF EXISTS bot_task_events_immutable();
--   DROP TABLE IF EXISTS bot_task_events;
--   DROP TABLE IF EXISTS bot_tasks;

CREATE TABLE IF NOT EXISTS bot_tasks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id uuid REFERENCES bots(id) ON DELETE CASCADE,
    conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
    application_id uuid REFERENCES applications(id) ON DELETE SET NULL,
    calendar_event_id uuid REFERENCES calendar_events(id) ON DELETE SET NULL,
    source_job_id uuid REFERENCES ai_jobs(id) ON DELETE SET NULL,
    title text NOT NULL CONSTRAINT bot_tasks_title_chk
        CHECK (char_length(title) BETWEEN 1 AND 500),
    status text NOT NULL DEFAULT 'open' CONSTRAINT bot_tasks_status_chk
        CHECK (status IN ('open', 'waiting', 'done', 'canceled')),
    revision bigint NOT NULL DEFAULT 1,
    due_at timestamptz,
    waiting_since timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bot_tasks_scope_idx
    ON bot_tasks (user_id, bot_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS bot_tasks_waiting_idx
    ON bot_tasks (waiting_since) WHERE status = 'waiting';

CREATE TABLE IF NOT EXISTS bot_task_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    task_id uuid NOT NULL REFERENCES bot_tasks(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id uuid REFERENCES bots(id) ON DELETE CASCADE,
    from_status text,
    to_status text NOT NULL,
    revision bigint NOT NULL,
    actor text NOT NULL DEFAULT 'bot',
    payload jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bot_task_events_task_idx
    ON bot_task_events (task_id, id);

CREATE OR REPLACE FUNCTION bot_task_events_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'bot_task_events is append-only';
END;
$$;

DROP TRIGGER IF EXISTS bot_task_events_immutable ON bot_task_events;
-- No UPDATE path; DELETE stays available so a user/bot cascade can erase the
-- history with its owner (schema_checks.sql, account purge).
CREATE TRIGGER bot_task_events_immutable
BEFORE UPDATE ON bot_task_events
FOR EACH STATEMENT EXECUTE FUNCTION bot_task_events_immutable();