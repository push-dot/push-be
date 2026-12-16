-- Code attachment bytes move to R2 (bucket binding ATTACHMENTS on code-api, key attachments/<owner>/<id>).
-- The table keeps metadata only. Rows uploaded before this held their bytes in `content`; they were
-- staging test data, so they are removed rather than copied.
-- Every deleted row (24 h cleanup, message or session delete freeing it and the cleanup removing it,
-- account purge cascading from users) queues its object key in code.code_attachment_purges through a
-- trigger; code-api's cron deletes the objects and the queue rows.
-- Revert:
--   DROP TRIGGER code_attachments_purge ON code.code_attachments;
--   DROP FUNCTION code.queue_attachment_purge();
--   DROP TABLE code.code_attachment_purges;
--   DELETE FROM code.code_attachments;
--   ALTER TABLE code.code_attachments DROP COLUMN object_key, ADD COLUMN content bytea NOT NULL;

DELETE FROM code.code_attachments;

ALTER TABLE code.code_attachments
    DROP COLUMN content,
    ADD COLUMN object_key text NOT NULL;

ALTER TABLE code.code_attachments
    ADD CONSTRAINT code_attachments_object_key_key UNIQUE (object_key);

CREATE TABLE code.code_attachment_purges (
    object_key text PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION code.queue_attachment_purge() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO code.code_attachment_purges (object_key) VALUES (OLD.object_key)
    ON CONFLICT (object_key) DO NOTHING;
    RETURN OLD;
END;
$$;

CREATE TRIGGER code_attachments_purge
AFTER DELETE ON code.code_attachments
FOR EACH ROW EXECUTE FUNCTION code.queue_attachment_purge();

CREATE INDEX code_attachments_unused_idx ON code.code_attachments (created_at) WHERE message_id IS NULL;
