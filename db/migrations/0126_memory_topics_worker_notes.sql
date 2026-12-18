-- Track 2-3 (O-29, O-31, M-16): long topic notes live outside the prompt, and worker notes
-- are append-only rows instead of a rewritten journal.
-- Revert:
--   DROP TABLE IF EXISTS bot_worker_notes;
--   DROP TABLE IF EXISTS user_memory_topics;

CREATE TABLE IF NOT EXISTS user_memory_topics (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id uuid REFERENCES bots(id) ON DELETE CASCADE,
    slug text NOT NULL CONSTRAINT user_memory_topics_slug_chk
        CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    title text NOT NULL CONSTRAINT user_memory_topics_title_chk
        CHECK (char_length(title) BETWEEN 1 AND 120),
    body text NOT NULL DEFAULT '' CONSTRAINT user_memory_topics_body_chk
        CHECK (char_length(body) <= 20000),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS user_memory_topics_scope_slug_key
    ON user_memory_topics (
        user_id, COALESCE(bot_id, '00000000-0000-0000-0000-000000000000'::uuid), slug);
CREATE INDEX IF NOT EXISTS user_memory_topics_scope_idx
    ON user_memory_topics (user_id, bot_id, updated_at DESC);

-- Workers never rewrite a note: a correction is a new row. The application exposes insert/select
-- only, so two concurrent workers cannot lose each other's writes.
CREATE TABLE IF NOT EXISTS bot_worker_notes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id uuid REFERENCES bots(id) ON DELETE CASCADE,
    job_id uuid,
    conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
    note text NOT NULL CONSTRAINT bot_worker_notes_note_chk
        CHECK (char_length(note) BETWEEN 1 AND 4000),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bot_worker_notes_scope_idx
    ON bot_worker_notes (user_id, bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS bot_worker_notes_job_idx
    ON bot_worker_notes (job_id) WHERE job_id IS NOT NULL;