-- Why an original is gone: a registration number alone keeps its old reason, any other or more kinds are
-- SENSITIVE_NUMBER. masked_kinds: what was hidden; NULL when nothing was, or the row is older than the column.
ALTER TABLE sources ADD COLUMN IF NOT EXISTS masked_kinds text[];

ALTER TABLE sources DROP CONSTRAINT IF EXISTS sources_original_removed_chk;
ALTER TABLE sources ADD CONSTRAINT sources_original_removed_chk
  CHECK (original_removed IS NULL OR original_removed IN ('RESIDENT_NUMBER', 'SENSITIVE_NUMBER'));
