-- The model a Code session runs on. The latest message that names one wins. NULL for sessions made before this column.

ALTER TABLE code.code_sessions
    ADD COLUMN model text;
