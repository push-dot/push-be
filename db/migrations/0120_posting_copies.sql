-- An edit made for a posting forks a posting-specific copy of a base document. The base and its
-- versions stay untouched; the copy points at the base and the posting (job_postings) or job it is for.
-- The unique copy index covers live rows only, so archiving a copy lets the next edit fork a new one.
-- Revert:
--   DROP INDEX IF EXISTS documents_posting_copy;  -- live copies only
--   ALTER TABLE documents DROP CONSTRAINT IF EXISTS documents_copy_target;
--   ALTER TABLE documents DROP COLUMN IF EXISTS job_id, DROP COLUMN IF EXISTS posting_id,
--     DROP COLUMN IF EXISTS base_document_id;

ALTER TABLE documents ADD COLUMN IF NOT EXISTS base_document_id uuid REFERENCES documents(id) ON DELETE SET NULL;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS posting_id uuid REFERENCES job_postings(id) ON DELETE SET NULL;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS job_id uuid REFERENCES jobs(id) ON DELETE SET NULL;
ALTER TABLE documents DROP CONSTRAINT IF EXISTS documents_copy_target;
ALTER TABLE documents ADD CONSTRAINT documents_copy_target CHECK (base_document_id IS NULL OR num_nonnulls(posting_id, job_id) = 1);
CREATE UNIQUE INDEX IF NOT EXISTS documents_posting_copy ON documents (base_document_id, COALESCE(posting_id, job_id)) WHERE base_document_id IS NOT NULL AND status <> 'ARCHIVED';
