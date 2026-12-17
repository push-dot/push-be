-- Storage step 5b: file bytes live only in R2, so the bytea columns go. Postgres keeps object_key.
--   sources, application_files, conversation_attachments, upload_images: content.
--   workspace_files: content (the markdown text in body stays).
--   material_bin: a binned file's snapshot drops its copied content field; the restore reads object_key.
-- The guard first stops the migration (and the deploy) while any row still holds bytes without a key.
-- Run scripts/r2-backfill.py until the guard passes. Sizes the listings read come from the bytes
-- before they go, for rows written before 0110/0112 recorded size.
-- Revert (the bytes do not come back; restore them from R2 if needed):
--   ALTER TABLE sources ADD COLUMN content bytea;
--   ALTER TABLE application_files ADD COLUMN content bytea;
--   ALTER TABLE conversation_attachments ADD COLUMN content bytea;
--   ALTER TABLE workspace_files ADD COLUMN content bytea;
--   ALTER TABLE upload_images ADD COLUMN content bytea;

DO $$
DECLARE
    unmoved text;
BEGIN
    SELECT string_agg(format('%s=%s', t, n), ', ') INTO unmoved
    FROM (
        SELECT 'sources' AS t, count(*) AS n FROM sources WHERE content IS NOT NULL AND object_key IS NULL
        UNION ALL
        SELECT 'application_files', count(*) FROM application_files WHERE content IS NOT NULL AND object_key IS NULL
        UNION ALL
        SELECT 'conversation_attachments', count(*) FROM conversation_attachments WHERE content IS NOT NULL AND object_key IS NULL
        UNION ALL
        SELECT 'workspace_files', count(*) FROM workspace_files WHERE content IS NOT NULL AND object_key IS NULL
        UNION ALL
        SELECT 'upload_images', count(*) FROM upload_images WHERE content IS NOT NULL AND object_key IS NULL
        UNION ALL
        SELECT 'material_bin', count(*) FROM material_bin
        WHERE kind = 'file' AND snapshot->>'content' IS NOT NULL AND snapshot->>'object_key' IS NULL
    ) c
    WHERE n > 0;
    IF unmoved IS NOT NULL THEN
        RAISE EXCEPTION 'file bytes not yet in R2 (rows with content and no object_key): %. Run scripts/r2-backfill.py, then migrate again.', unmoved;
    END IF;
END $$;

UPDATE conversation_attachments SET size = octet_length(content) WHERE size IS NULL AND content IS NOT NULL;
UPDATE upload_images SET size = octet_length(content) WHERE size IS NULL AND content IS NOT NULL;
UPDATE material_bin SET snapshot = snapshot - 'content' WHERE kind = 'file' AND snapshot ? 'content';

ALTER TABLE sources DROP COLUMN content;
ALTER TABLE application_files DROP COLUMN content;
ALTER TABLE conversation_attachments DROP COLUMN content;
ALTER TABLE workspace_files DROP COLUMN content;
ALTER TABLE upload_images DROP COLUMN content;
