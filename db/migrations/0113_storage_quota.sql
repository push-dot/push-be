-- Storage step 6: one storage quota per person, and a daily sweep for R2 objects no row references.
--   conversation_attachments.uploaded_by: who uploaded an employer attachment. Rows from before take the
--     conversation's owner, the member who started it. The quota counts attachments against the company
--     (indexed by company_id), not this person.
--   size: rows that still hold their bytes get their size from them, so the quota can sum sizes alone.
--   storage_sweeps: where core's daily sweep stopped listing each bucket (FILES, IMAGES); '' starts over.
-- Revert:
--   DROP TABLE storage_sweeps;
--   DROP INDEX conversation_attachments_company_idx;
--   DROP INDEX conversation_attachments_uploaded_by_idx;
--   ALTER TABLE conversation_attachments DROP COLUMN uploaded_by;

ALTER TABLE conversation_attachments ADD COLUMN uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL;

UPDATE conversation_attachments a SET uploaded_by = c.user_id
FROM conversations c WHERE c.id = a.conversation_id AND a.uploaded_by IS NULL;

CREATE INDEX conversation_attachments_uploaded_by_idx ON conversation_attachments (uploaded_by) WHERE uploaded_by IS NOT NULL;
CREATE INDEX conversation_attachments_company_idx ON conversation_attachments (company_id);

UPDATE conversation_attachments SET size = octet_length(content) WHERE size IS NULL AND content IS NOT NULL;
UPDATE upload_images SET size = octet_length(content) WHERE size IS NULL AND content IS NOT NULL;

CREATE TABLE storage_sweeps (
    bucket text PRIMARY KEY,
    after_key text NOT NULL
);
