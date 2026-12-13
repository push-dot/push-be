-- Link a Code session to the bot thread that opened it during a bot run.

ALTER TABLE code.code_sessions
    ADD COLUMN bot_id uuid REFERENCES bots(id) ON DELETE SET NULL;

CREATE INDEX code_sessions_bot_idx
    ON code.code_sessions (bot_id)
    WHERE bot_id IS NOT NULL;