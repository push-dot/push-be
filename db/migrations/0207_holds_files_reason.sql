-- An original that held a file nobody had read is gone too: only its masked text is kept.
ALTER TABLE sources DROP CONSTRAINT IF EXISTS sources_original_removed_chk;
ALTER TABLE sources ADD CONSTRAINT sources_original_removed_chk
  CHECK (original_removed IS NULL OR original_removed IN ('RESIDENT_NUMBER', 'SENSITIVE_NUMBER', 'HOLDS_FILES'));
