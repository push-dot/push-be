-- Storage step 4: employer PDF attachments and harness artifact PDFs keep their bytes in R2 (FILES bucket).
--   conversation_attachments: attachments/<conversation_id>/<id>; size is kept for the gateway's listing.
--   workspace_files: workspace/<conversation_id>/<url-encoded name>, written by the AI service. Text state
--   (body) stays in Postgres.
-- Rows written before this keep their bytea until the step 5 backfill. Each delete (archive, conversation or
-- company delete, flow reset) queues the key in file_purges through queue_file_purge (0109).
-- Revert:
--   DROP TRIGGER conversation_attachments_file_purge ON conversation_attachments;
--   DROP TRIGGER workspace_files_file_purge ON workspace_files;
--   ALTER TABLE workspace_files DROP COLUMN object_key;
--   ALTER TABLE conversation_attachments DROP COLUMN object_key, DROP COLUMN size;  -- after moving bytes back
--   ALTER TABLE conversation_attachments ALTER COLUMN content SET NOT NULL;

ALTER TABLE conversation_attachments
    ALTER COLUMN content DROP NOT NULL,
    ADD COLUMN object_key text,
    ADD COLUMN size integer;

ALTER TABLE workspace_files ADD COLUMN object_key text;

CREATE INDEX conversation_attachments_object_key_idx ON conversation_attachments (object_key) WHERE object_key IS NOT NULL;
CREATE INDEX workspace_files_object_key_idx ON workspace_files (object_key) WHERE object_key IS NOT NULL;

CREATE TRIGGER conversation_attachments_file_purge AFTER DELETE ON conversation_attachments
FOR EACH ROW EXECUTE FUNCTION queue_file_purge();
CREATE TRIGGER workspace_files_file_purge AFTER DELETE ON workspace_files
FOR EACH ROW EXECUTE FUNCTION queue_file_purge();
