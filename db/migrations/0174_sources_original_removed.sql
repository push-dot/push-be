-- Why the uploaded original is gone and the row holds its masked text instead. NULL: the row holds what was uploaded.
ALTER TABLE sources ADD COLUMN IF NOT EXISTS original_removed text;

ALTER TABLE sources DROP CONSTRAINT IF EXISTS sources_original_removed_chk;
ALTER TABLE sources ADD CONSTRAINT sources_original_removed_chk CHECK (original_removed IS NULL OR original_removed = 'RESIDENT_NUMBER');
